import {
  ClientSideConnection,
  RequestError,
} from "@agentclientprotocol/sdk-v1";
import type {
  InitializeResponse,
  NewSessionResponse,
  SessionNotification,
  RequestPermissionRequest,
  RequestPermissionResponse,
  StopReason,
  CreateElicitationRequest,
  CreateElicitationResponse,
} from "@agentclientprotocol/sdk-v1";
import type {
  AcpAttentionQuestion,
  AcpChatContext,
} from "@cocalc/conat/ai/acp/types";
import type { AcpImageAttachment } from "./types";
import { claudeParentToolUseId } from "./claude-subagents";
import { harnessQuestionForm } from "./harness-questions";
import {
  harnessHasSessionGuidance,
  harnessProjectSessionInstructions,
  harnessSessionGuidance,
} from "./harness-context";
import type { Readable, Writable } from "node:stream";
import { createHash, randomUUID } from "node:crypto";
import {
  parseAcpHarnessCredential,
  parseAcpHarnessProfile,
} from "@cocalc/util/ai/runtime";
import type {
  AcpHarnessCredential,
  AcpHarnessProfile,
} from "@cocalc/util/ai/runtime";
import { withTurnFailure } from "@cocalc/conat/ai/acp/turn-outcome";
import { claudeSignInRefusal } from "@cocalc/util/ai/claude-sign-in";
import { harnessTransport } from "./harness-transport";
import getLogger from "@cocalc/backend/logger";
import {
  diagnosticError,
  HarnessStderrDiagnostics,
  recordHarnessDiagnostic,
} from "./harness-diagnostics";
import {
  CLAUDE_SDK_MESSAGE_METHOD,
  harnessRetry,
  type HarnessRetry,
} from "./harness-retry";
import {
  ACP_MAX_IMAGE_BYTES,
  ACP_MAX_TOTAL_IMAGE_BYTES,
  ACP_MAX_IMAGES,
  ACP_MAX_PROMPT_BYTES,
  ACP_MAX_OUTBOUND_FRAME_BYTES,
} from "@cocalc/util/ai/harness-limits";
import {
  defaultClaudeModel,
  harnessSessionControls,
  parseHarnessSessionSettings,
  resolveClaudeConfigValue,
} from "@cocalc/util/ai/harness-controls";
import type {
  HarnessSessionControls,
  HarnessSessionSettings,
} from "@cocalc/util/ai/harness-controls";
import {
  AGENT_ENDED_GUIDANCE,
  NO_STOP_RECORDED_GUIDANCE,
  type SessionOpenTurn,
} from "./cut-off-turn";
import { CLAUDE_CODE_QUALIFICATION } from "@cocalc/util/ai/qualified-harnesses";
import {
  claudeTurnModelUsage,
  type AgentTurnModelUsage,
} from "@cocalc/util/ai/agent-turn-usage";
import {
  isSupportedClaudeSubscriptionPlan,
  CLAUDE_SUBSCRIPTION_PLAN_ERROR,
} from "@cocalc/util/ai/claude-subscription-plan";

function unsupportedCallback(method: string): () => Promise<never> {
  return async () => {
    throw RequestError.methodNotFound(method);
  };
}

/** How long an agent that cancelled a turn by itself has to end: one that was
 * told to end (SIGTERM) first cancels its turn and cleans up. */
const AGENT_END_WAIT_MS = 15_000;

export interface HarnessProcess {
  /**
   * Which version of the session instructions each saved session last
   * received. A resumed Claude Code session keeps the system prompt it
   * started with, so the client sends newer instructions with its next turn.
   */
  sessionInstructions?: {
    get(sessionId: string): string | undefined | Promise<string | undefined>;
    set(sessionId: string, version: string): void | Promise<void>;
  };
  /**
   * Which saved sessions have a turn the agent never ended: marked when a
   * turn is sent, cleared once the agent ends it. A mark found when a session
   * is resumed means that its agent didn't end that turn (a project or host
   * restart, say, or it answered with an error); tools may have been cut off.
   */
  sessionOpenTurns?: {
    get(
      sessionId: string,
    ): SessionOpenTurn | undefined | Promise<SessionOpenTurn | undefined>;
    set(sessionId: string, turn: SessionOpenTurn): void | Promise<void>;
    close(sessionId: string): void | Promise<void>;
  };
  stdout: Readable;
  stdin: Writable;
  stderr: Readable;
  /** Must resolve on process exit, including startup errors. */
  closed: Promise<void>;
  /**
   * Managed CoCalc connector: issue the agent's scoped credential for one
   * turn (if its connector is enabled) and revoke it when the turn ends.
   */
  beginConnectorTurn?(chat: AcpChatContext): Promise<string | void>;
  endConnectorTurn?(): Promise<void>;
  /** Launcher must terminate the execution boundary, including descendants. */
  stop(): Promise<void>;
  /**
   * Whether work the agent started in a shell (a background job, say) is
   * still running: an idle agent is not disposed while it is. A launcher
   * that knows nothing of such work leaves this out.
   */
  hasBackgroundWork?(): Promise<boolean>;
  /**
   * Trusted launcher fact: the agent authenticates only with a long-lived
   * subscription token (the relay's), which cannot report the account's plan.
   */
  subscriptionAuth?: "oauth-token";
  /**
   * Trusted launcher check of a subscription agent run in the project
   * (subscriptionAuth "oauth-token"): the host
   * resolves, NOW, the credential it holds behind the relay and answers with
   * a proof for this turn's nonce. It is asked at each turn whose agent
   * reported no identity; see HostSubscriptionProof. An identity the agent
   * does report is judged exactly as before.
   */
  hostSubscriptionIdentity?(turn: {
    nonce: string;
  }): Promise<HostSubscriptionProof | undefined>;
  /**
   * Trusted launcher fact: settings env pinned for every session of this
   * process at Claude Code's flag-settings tier, which outranks the user's and
   * the project's settings files. The launcher of a subscription agent in the
   * project pins its relay route with it, so no settings file can send the
   * relay token or the conversation anywhere else.
   */
  pinnedSettingsEnv?: Record<string, string>;
}

/** How long a turn waits for the host's proof; no answer in time is a fail. */
const HOST_SUBSCRIPTION_PROOF_TIMEOUT_MS = 10_000;

/**
 * The host's answer for one turn: it resolved this account's subscription
 * credential for this project just now, and holds it behind the in-project
 * relay. A turn accepts it only when every field matches its own binding and
 * nonce.
 */
export interface HostSubscriptionProof {
  kind: "in-project-relay";
  projectId: string;
  accountId: string;
  credentialId: string;
  nonce: string;
}

export interface HarnessBinding {
  projectId: string;
  accountId: string;
  profile: AcpHarnessProfile;
  credential: AcpHarnessCredential;
}

export type HarnessLauncher = (
  binding: HarnessBinding,
  sessionId?: string,
) => Promise<HarnessProcess>;
/** Posts the agent's questions to the person; it never waits for answers. */
export type HarnessQuestionHandler = (
  questions: AcpAttentionQuestion[],
) => Promise<void>;
export type HarnessEvent =
  | { type: "message" | "thinking"; text: string; messageId?: string }
  | { type: "update"; update: SessionNotification["update"] }
  | {
      type: "permission";
      toolCallId: string;
      outcome: "allowed" | "cancelled";
    }
  // The agent sends its last model request again (see harness-retry.ts).
  | ({ type: "retry" } & HarnessRetry);

const REQUEST_ACTIONS = {
  initialize: "start the agent runtime",
  "session/new": "open a session to load models and settings",
  "session/load": "resume this conversation",
  "session/resume": "resume this conversation",
  "session/fork": "copy this conversation",
  "session/set_mode": "apply the selected mode",
  "session/set_config_option": "apply the selected model or thinking level",
  "session/prompt": "process this message",
  "session/steering": "deliver guidance to the running agent",
  "session/cancel": "interrupt the running agent",
} as const;
type RequestMethod = keyof typeof REQUEST_ACTIONS;

const CLAUDE_AUTH_STATUS_METHOD = "_auth/status_update";

export function claudeAccountApiKeySessionMeta(
  systemPromptAppend?: string,
  pinnedEnv?: Record<string, string>,
): Record<string, unknown> {
  return {
    ...(systemPromptAppend
      ? { systemPrompt: { append: systemPromptAppend } }
      : {}),
    claudeCode: {
      // Only its notice that a model request is sent again: otherwise the
      // agent is silent meanwhile, which can take minutes.
      emitRawSDKMessages: [{ type: "system", subtype: "api_retry" }],
      options: {
        // The pinned adapter resets Bedrock/Vertex when pinning a provider,
        // but does not yet reset Foundry. Settings env overrides process env.
        // A pinned route also turns off apiKeyHelper, so no settings file
        // can swap in another credential.
        settings: pinnedEnv
          ? {
              env: { CLAUDE_CODE_USE_FOUNDRY: "0", ...pinnedEnv },
              apiKeyHelper: "",
            }
          : { env: { CLAUDE_CODE_USE_FOUNDRY: "0" } },
      },
    },
  };
}

/**
 * Sent with the first turn of a resumed session whose system prompt holds
 * older CoCalc instructions: the current ones, replacing those.
 */
export function instructionsUpdatePrompt(instructions: string): string {
  return `[CoCalc session instructions update]
CoCalc's session instructions changed after this session started, and your system prompt still holds the older copy. The current instructions follow. From now on they replace the older ones, including the CoCalc skill.

${instructions}
[/CoCalc session instructions update]

`;
}

/**
 * Sent with the first turn of a resumed session whose previous turn didn't end
 * (its process stopped, or it answered with an error such as a refused
 * sign-in): the agent's tools then still running were cut off, and Claude Code records them as rejected or interrupted by the
 * user. The note says what CoCalc knows of it, and no more. The agent goes on,
 * only if it is known that no Stop is recorded and the message wasn't withdrawn.
 */
export function interruptedTurnPrompt(turn: SessionOpenTurn = "open"): string {
  return `[CoCalc note]
${
  turn === "ended"
    ? `Your previous turn was cut off. ${AGENT_ENDED_GUIDANCE}`
    : turn === "stopped"
      ? "Your process ended during your previous turn, and the person pressed Stop for it. Tool calls cut off then may show as rejected or interrupted. Do not resume them on your own: ask, or follow the person's latest message."
      : turn === "withdrawn"
        ? "Your previous turn was cut off, and the sender of its message has withdrawn that message. Do not go on with that work on your own: ask, or follow the latest message."
        : turn === "open"
          ? `Your previous turn was cut off before it ended. ${NO_STOP_RECORDED_GUIDANCE}`
          : "Your previous turn was cut off, and it isn't known here why. Do not go on with that work on your own: ask, or follow the person's latest message."
}
[/CoCalc note]

`;
}

export function isClaudeSubscriptionStatus(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const status = value as Record<string, unknown>;
  if (status.kind !== "account") return false;
  const account = status.account;
  if (!account || typeof account !== "object" || Array.isArray(account))
    return false;
  const plan = (account as Record<string, unknown>).plan;
  return isSupportedClaudeSubscriptionPlan(plan);
}

export class HarnessError extends Error {
  constructor(
    public readonly code:
      | "unavailable"
      | "outcome_unknown"
      | "unsupported"
      | "rejected",
    message: string,
    // The agent's process was killed (SIGKILL), e.g. at a memory limit.
    public readonly killed = false,
    // The agent's program ended on its own in the middle of a turn, in an
    // orderly way (e.g. SIGTERM), and nobody had asked it to stop.
    public readonly ended = false,
  ) {
    super(message);
  }
}

/** Preserve the primary failure without claiming unsuccessful cleanup stopped work. */
export async function disposeFailedHarness(
  error: unknown,
  dispose: () => Promise<void>,
): Promise<never> {
  try {
    await dispose();
  } catch {
    throw new HarnessError(
      error instanceof HarnessError ? error.code : "outcome_unknown",
      `${error instanceof HarnessError ? error.message : "ACP operation failed"}; runtime cleanup could not be confirmed. The harness may still be running.`,
    );
  }
  throw error;
}

/** One principal/profile-bound native session, independent of Codex auth/recovery. */
function assertValidImages(images: readonly AcpImageAttachment[]): void {
  if (
    images.length > ACP_MAX_IMAGES ||
    images.some(
      ({ data, mimeType }) =>
        !["image/png", "image/jpeg", "image/gif", "image/webp"].includes(
          mimeType,
        ) ||
        typeof data !== "string" ||
        data.length > Math.ceil(ACP_MAX_IMAGE_BYTES / 3) * 4 ||
        data.length % 4 !== 0 ||
        !/^[A-Za-z0-9+/]*={0,2}$/.test(data) ||
        Buffer.byteLength(data, "base64") > ACP_MAX_IMAGE_BYTES,
    )
  )
    throw new HarnessError(
      "rejected",
      "ACP accepts up to 8 PNG, JPEG, GIF or WebP images, at most 5 MiB each",
    );
  if (
    images.reduce(
      (bytes, { data }) => bytes + Buffer.byteLength(data, "base64"),
      0,
    ) > ACP_MAX_TOTAL_IMAGE_BYTES
  )
    throw new HarnessError(
      "rejected",
      "ACP images exceed the 10 MiB total limit",
    );
}

function promptBlocks(text: string, images: readonly AcpImageAttachment[]) {
  return [
    { type: "text" as const, text },
    ...images.map(({ data, mimeType }) => ({
      type: "image" as const,
      data,
      mimeType,
    })),
  ];
}

// Resuming a session replays its whole history before the agent can answer,
// so a long conversation can take far longer than an ordinary request. With
// the general 30 s bound, such a session failed every turn at session/load.
export const DEFAULT_SESSION_LOAD_TIMEOUT_MS = 180_000;

const logger = getLogger("ai:acp:harness-client");

export function resolveSessionLoadTimeoutMs(
  requestTimeoutMs: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const configured = Number(env.COCALC_ACP_SESSION_LOAD_TIMEOUT_MS);
  const value =
    Number.isFinite(configured) && configured > 0
      ? Math.floor(configured)
      : DEFAULT_SESSION_LOAD_TIMEOUT_MS;
  // setTimeout fires at once for delays above 2^31 - 1 ms, so a huge value
  // meant as "wait forever" would fail every resume immediately.
  return Math.min(Math.max(value, requestTimeoutMs), MAX_TIMER_MS);
}

const MAX_TIMER_MS = 2_147_483_647;

export class AcpHarnessClient {
  private connection: ClientSideConnection;
  private session?: NewSessionResponse;
  private active = false;
  private opening = false;
  private configuring = false;
  private canceled = false;
  private disposed = false;
  private failure?: Error;
  private readonly stderrDiagnostics = new HarnessStderrDiagnostics();
  private diagnosticId?: string;
  private pendingRequests = 0;
  private readonly startedAt = Date.now();
  private output: Promise<void> = Promise.resolve();
  private pendingBytes = 0;
  private listener?: (event: HarnessEvent) => Promise<void>;
  private info!: InitializeResponse;
  private shutdown?: Promise<void>;
  private cancelTimer?: ReturnType<typeof setTimeout>;
  private readonly binding: HarnessBinding;
  private readonly timeoutMs: number;
  /**
   * session/load replays the saved history, so it gets its own, longer budget.
   * session/resume shares it: it skips the replay, but still reads the saved
   * session and starts the agent, which slow storage can stretch past 30 s.
   */
  private readonly sessionLoadTimeoutMs: number;
  private authStatus?: unknown;
  /** Newer session instructions for a resumed session's next turn. */
  private instructionsUpdate?: { text: string; version: string };
  /** A resumed session whose previous process stopped mid-turn: its next
   * turn says so (see interruptedTurnPrompt). */
  private interruptedTurn?: SessionOpenTurn;
  /** The turn that runs has its mark (sessionOpenTurns). */
  private turnMarked = false;
  private finishAuthWait?: () => void;

  private constructor(
    binding: HarnessBinding,
    private process: HarnessProcess,
    timeoutMs: number,
    private readonly questionHandler?: HarnessQuestionHandler,
  ) {
    this.binding = {
      ...binding,
      profile: parseAcpHarnessProfile(binding.profile),
      credential: parseAcpHarnessCredential(
        binding.credential,
        binding.profile,
      ),
    };
    this.timeoutMs = timeoutMs;
    this.sessionLoadTimeoutMs = resolveSessionLoadTimeoutMs(timeoutMs);
    process.stderr.on("data", (chunk) => this.stderrDiagnostics.append(chunk));
    process.stderr.on("error", () => this.fail(Error("ACP stderr failed")));
    process.stdin.on("error", () => this.fail(Error("ACP stdin closed")));
    this.connection = new ClientSideConnection(
      () => ({
        sessionUpdate: (notification) => this.onUpdate(notification),
        requestPermission: (request) => this.permission(request),
        createElicitation: (request) => this.question(request),
        extNotification: (method, params) => {
          if (method === CLAUDE_AUTH_STATUS_METHOD) {
            this.authStatus = params.authStatus;
            if (this.authStatus != null) this.finishAuthWait?.();
          } else if (method === CLAUDE_SDK_MESSAGE_METHOD) {
            void this.onSdkMessage(params);
          }
        },
        // The SDK's legacy adapter otherwise reports empty success for absent
        // optional callbacks, even though we do not advertise these capabilities.
        readTextFile: unsupportedCallback("fs/read_text_file"),
        writeTextFile: unsupportedCallback("fs/write_text_file"),
        createTerminal: unsupportedCallback("terminal/create"),
        terminalOutput: unsupportedCallback("terminal/output"),
        releaseTerminal: unsupportedCallback("terminal/release"),
        waitForTerminalExit: unsupportedCallback("terminal/wait_for_exit"),
        killTerminal: unsupportedCallback("terminal/kill"),
      }),
      harnessTransport(process.stdout, process.stdin, (error) =>
        this.fail(error),
      ),
    );
    void process.closed.then(
      () => this.fail(Error("ACP process exited")),
      () => this.fail(Error("ACP process failed")),
    );
  }

  static async start(
    binding: HarnessBinding,
    launch: HarnessLauncher,
    timeoutMs = 30_000,
    questionHandler?: HarnessQuestionHandler,
  ): Promise<AcpHarnessClient> {
    const profile = parseAcpHarnessProfile(binding.profile);
    const credential = parseAcpHarnessCredential(binding.credential, profile);
    if (!binding.projectId || !binding.accountId)
      throw Error("ACP principal binding is required");
    const launched = await launch({ ...binding, profile, credential });
    const client = new AcpHarnessClient(
      { ...binding, profile, credential },
      launched,
      timeoutMs,
      questionHandler,
    );
    try {
      client.info = await client.request(
        client.connection.initialize({
          protocolVersion: 1,
          clientInfo: { name: "cocalc", version: "1" },
          // No host filesystem, terminals, URL or secret/login callbacks.
          clientCapabilities: {
            ...(questionHandler ? { elicitation: { form: {} } } : {}),
            // The pinned Claude adapter resolves model defaults and applies
            // concrete effort to the SDK when this extension is negotiated.
            ...(profile.version === 2 && profile.id === "claude-code"
              ? {
                  _meta: {
                    jetbrains: {
                      air: { version: 1, capabilities: ["recommendedValue"] },
                    },
                  },
                }
              : {}),
          },
        }),
        "initialize",
      );
      if (client.info.protocolVersion !== 1)
        throw new HarnessError(
          "unsupported",
          "Harness did not negotiate ACP v1",
        );
      if (
        credential.mode === "account-subscription" &&
        (client.info.agentInfo?.name !==
          CLAUDE_CODE_QUALIFICATION.package.name ||
          client.info.agentInfo?.version !==
            CLAUDE_CODE_QUALIFICATION.package.version)
      )
        throw new HarnessError(
          "unsupported",
          "Claude subscriptions require the qualified Claude adapter",
        );
      return client;
    } catch (error) {
      return await disposeFailedHarness(error, () => client.dispose());
    }
  }

  get capabilities(): InitializeResponse {
    return structuredClone(this.info);
  }
  get sessionId(): string | undefined {
    return this.session?.sessionId;
  }
  get running(): boolean {
    return this.active;
  }
  get supportsSteering(): boolean {
    return (
      (this.info._meta as { steering?: { supported?: boolean } } | undefined)
        ?.steering?.supported === true
    );
  }
  /** Issue this turn's CoCalc connector credential, if the launcher supports it. */
  async beginConnectorTurn(chat: AcpChatContext): Promise<string | void> {
    return await this.process.beginConnectorTurn?.(chat);
  }

  /** Revoke the current turn's CoCalc connector credential. */
  async endConnectorTurn(): Promise<void> {
    await this.process.endConnectorTurn?.();
  }

  get controls(): HarnessSessionControls {
    return harnessSessionControls(this.session ?? {});
  }

  /**
   * Clone persisted native context without loading it or starting inference.
   * With upToMessageId (an assistant message's ACP message id), the copy ends
   * at that message: Claude Code's adapter takes the fork point in the
   * _meta.jetbrains.air.fork field it defines for this.
   */
  async fork(
    sessionId: string,
    { upToMessageId }: { upToMessageId?: string } = {},
  ): Promise<{ sessionId: string }> {
    this.assertRuntimeOpen();
    if (this.session || this.active || this.opening)
      throw new HarnessError("unavailable", "ACP fork requires a fresh client");
    if (!this.info.agentCapabilities?.sessionCapabilities?.fork)
      throw new HarnessError(
        "unsupported",
        "This harness does not support copying session context",
      );
    if (!sessionId.trim()) throw Error("Missing source session ID");
    this.opening = true;
    try {
      const result = await this.request(
        this.connection.unstable_forkSession({
          sessionId,
          cwd: this.binding.profile.cwd,
          ...(upToMessageId
            ? {
                _meta: {
                  jetbrains: {
                    air: { fork: { version: 1, messageId: upToMessageId } },
                  },
                },
              }
            : {}),
        }),
        "session/fork",
        false,
        true,
      );
      if (!result.sessionId?.trim() || result.sessionId === sessionId)
        throw new HarnessError(
          "rejected",
          "Harness did not return an independent copied session",
        );
      return { sessionId: result.sessionId };
    } finally {
      this.opening = false;
    }
  }

  /** Apply the admitted choices while idle; never mutate an in-flight turn. */
  async configure(settings: HarnessSessionSettings): Promise<void> {
    this.assertRuntimeOpen();
    if (!this.session || this.active || this.opening || this.configuring)
      throw new HarnessError(
        "unavailable",
        "ACP session must be idle and open",
      );
    const selected = parseHarnessSessionSettings(settings);
    // Claude omits the speed control for models without fast mode. A saved
    // explicit "off" remains satisfied, but never silently discard "on".
    const absentClaudeFastOff = (
      id: string,
      value: string,
      advertised: boolean,
    ) =>
      !advertised &&
      this.binding.profile.version === 2 &&
      this.binding.profile.id === "claude-code" &&
      id === "fast" &&
      value === "off";
    this.configuring = true;
    try {
      if (selected.modeId != null) {
        const control = this.controls.mode;
        if (!control?.options.some(({ value }) => value === selected.modeId))
          throw new HarnessError(
            "unsupported",
            "Selected ACP mode is not advertised by this session",
          );
        if (control.currentValue !== selected.modeId) {
          await this.request(
            this.connection.setSessionMode({
              sessionId: this.session.sessionId,
              modeId: selected.modeId,
            }),
            "session/set_mode",
          );
          this.session.modes!.currentModeId = selected.modeId;
        }
      }
      const claude =
        this.binding.profile.version === 2 &&
        this.binding.profile.id === "claude-code";
      if (claude && !selected.configOptions?.some(({ id }) => id === "model")) {
        // No model chosen: run CoCalc's default, not Claude Code's plan default.
        const model = this.controls.configOptions.find(
          ({ id }) => id === "model",
        );
        const value = model && defaultClaudeModel(model);
        if (value)
          selected.configOptions = [
            { id: "model", value },
            ...(selected.configOptions ?? []),
          ];
      }
      for (const choice of selected.configOptions ?? []) {
        const control = this.controls.configOptions.find(
          ({ id }) => id === choice.id,
        );
        if (absentClaudeFastOff(choice.id, choice.value, control != null))
          continue;
        if (control && claude)
          choice.value = resolveClaudeConfigValue(control, choice.value);
        if (!control?.options.some(({ value }) => value === choice.value))
          throw new HarnessError(
            "unsupported",
            `Selected ACP configuration ${JSON.stringify(choice.id)} value ${JSON.stringify(choice.value)} is not advertised by this session. Choose an available value in agent settings.`,
          );
        if (control.currentValue === choice.value) continue;
        const response = await this.request(
          this.connection.setSessionConfigOption({
            sessionId: this.session.sessionId,
            configId: choice.id,
            value: choice.value,
          }),
          "session/set_config_option",
        );
        this.session.configOptions = response.configOptions;
        // Changing a model can change the other controls. Use the returned
        // catalog for subsequent selections and verify the effective value.
        const effective = this.controls.configOptions.find(
          ({ id }) => id === choice.id,
        );
        if (effective?.currentValue !== choice.value)
          throw new HarnessError(
            "rejected",
            "Harness did not apply the selected ACP configuration value",
          );
      }
      // A later setting (such as model) can reset an earlier selection.
      // Do not start inference unless the complete admitted selection survives.
      if (selected.configOptions?.length) {
        const effective = this.controls.configOptions;
        if (
          selected.configOptions.some(({ id, value }) => {
            const control = effective.find((control) => control.id === id);
            return (
              !absentClaudeFastOff(id, value, control != null) &&
              control?.currentValue !== value
            );
          })
        )
          throw new HarnessError(
            "rejected",
            "Harness did not retain the complete selected ACP configuration",
          );
      }
    } finally {
      this.configuring = false;
    }
  }

  private fail(error: Error) {
    if (this.disposed) return;
    this.failure ??= error;
    // A pending request records its operation and rejection details in catch.
    // Idle exits have no request to do that, so record before sealing stderr.
    if (!this.pendingRequests)
      this.recordFailure(error, "runtime/failure", this.startedAt, false);
    void this.dispose().catch(() => {});
  }

  private recordFailure(
    error: unknown,
    method: RequestMethod | "runtime/failure",
    startedAt: number,
    protocolRejection: boolean,
  ): string {
    return (this.diagnosticId ??= recordHarnessDiagnostic({
      method,
      projectId: this.binding.projectId,
      accountId: this.binding.accountId,
      sessionId: this.session?.sessionId,
      elapsedMs: Date.now() - startedAt,
      protocolRejection,
      error,
      failure: this.failure,
      stderr: this.stderrDiagnostics,
    }));
  }

  private diagnosticSuffix(): string {
    return this.diagnosticId ? ` [Diagnostic ID: ${this.diagnosticId}]` : "";
  }

  private assertRuntimeOpen(): void {
    if (this.disposed || this.failure)
      throw new HarnessError(
        "unavailable",
        "ACP runtime is closed" + this.diagnosticSuffix(),
      );
  }

  private async request<T>(
    operation: Promise<T>,
    method: RequestMethod,
    prompt = false,
    mutation = false,
  ): Promise<T> {
    const startedAt = Date.now();
    this.pendingRequests++;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const closed = this.connection.closed.then(() => {
      throw Error("ACP connection closed");
    });
    const deadline = new Promise<never>((_, reject) => {
      if (!prompt)
        timer = setTimeout(
          () => reject(Error("ACP request timed out")),
          method === "session/load" || method === "session/resume"
            ? this.sessionLoadTimeoutMs
            : this.timeoutMs,
        );
    });
    try {
      // Observe every promise even when a prior output failure already closed
      // the runtime. Otherwise the close rejection can escape unhandled.
      const result = await Promise.race([
        operation,
        closed,
        deadline,
        ...(this.failure || this.disposed
          ? [Promise.reject(Error("ACP runtime unavailable"))]
          : []),
      ]);
      // How long resumes take, so the session/load budget can be judged from
      // real replays (failures are already recorded as diagnostics).
      if (method === "session/load" || method === "session/resume")
        logger.info(`ACP ${method} completed`, {
          elapsed_ms: Date.now() - startedAt,
          timeout_ms: this.sessionLoadTimeoutMs,
        });
      return result;
    } catch (error) {
      const protocolRejection =
        !this.failure &&
        !this.connection.signal.aborted &&
        typeof (error as any)?.code === "number";
      // An agent's internal error (e.g. its Claude Code process died) is
      // explained on its stderr, written as it answers: let that arrive.
      if (protocolRejection && (error as any).code === -32603)
        await this.stderrDiagnostics.quiet();
      // A launch refused before the agent ever ran explains itself on stderr
      // as the connection closes.
      if (!protocolRejection && !prompt && !mutation)
        await this.stderrDiagnostics.quiet();
      const diagnosticId = this.recordFailure(
        error,
        method,
        startedAt,
        protocolRejection,
      );
      // An adapter whose agent process was SIGKILLed (e.g. by the kernel at
      // the project's memory limit) reports a generic internal error; the
      // kill shows in its stderr. Say so, and let the host recover.
      const killed = [
        ...diagnosticError(error).signals,
        ...this.stderrDiagnostics.snapshot().signals,
      ].includes("killed");
      this.fail(Error("ACP operation failed"));
      // The host's cgroup lock stayed busy past the launcher's retries: a
      // moment of contention on the host, not a broken agent or project.
      if (
        !prompt &&
        !mutation &&
        !protocolRejection &&
        this.stderrDiagnostics.snapshot().signals.includes("host_busy")
      )
        throw new HarnessError(
          "unavailable",
          `The project's host was too busy to start ${this.binding.profile.id === "claude-code" ? "Claude" : "the agent"}; try again in a moment. [Diagnostic ID: ${diagnosticId}]`,
        );
      if (killed)
        throw new HarnessError(
          prompt || mutation ? "outcome_unknown" : "unavailable",
          `${this.agentName()}'s process was killed (SIGKILL) while it was working. [Diagnostic ID: ${diagnosticId}]`,
          true,
        );
      const rejected = new HarnessError(
        protocolRejection
          ? "rejected"
          : prompt || mutation
            ? "outcome_unknown"
            : "unavailable",
        (protocolRejection
          ? this.rejectionMessage(error, method)
          : mutation
            ? "ACP copy outcome is uncertain; do not automatically retry"
            : prompt
              ? "ACP delivery or completion is uncertain; do not automatically resend this turn"
              : "ACP runtime unavailable or setup timed out") +
          ` [Diagnostic ID: ${diagnosticId}]`,
      );
      // Said as data, so the host need not guess it from the text above.
      const { credential } = this.binding;
      if (
        protocolRejection &&
        credential.mode === "account-subscription" &&
        claudeSignInRefusal(error)
      )
        withTurnFailure(rejected, {
          kind: "sign-in",
          credential_id: credential.credentialId,
        });
      throw rejected;
    } finally {
      this.pendingRequests--;
      if (timer) clearTimeout(timer);
    }
  }

  /** Funded by a Claude subscription. */
  private subscription(): boolean {
    return this.binding.credential.mode === "account-subscription";
  }

  private agentName(): string {
    return this.binding.profile.id === "claude-code" ? "Claude" : "The agent";
  }

  private rejectionMessage(error: unknown, method: RequestMethod): string {
    const { code, data } = error as {
      code: number;
      data?: { cwd?: unknown; errorKind?: unknown };
    };
    const subscription = this.subscription();
    const agent = this.agentName();
    let recovery: string;
    if (code === -32000) {
      recovery = subscription
        ? "Sign-in is required. Open agent settings and reconnect your Claude subscription."
        : "Authentication is required. Open agent settings and check the selected connection.";
    } else if (subscription && claudeSignInRefusal(error)) {
      // The turn may have run tools before that request: say so, and do not
      // ask for the whole message to be sent again.
      recovery =
        "Claude refused the subscription's sign-in. Check the agent activity to see what finished. Then open agent settings and reconnect your Claude subscription.";
    } else if (
      (method === "session/load" || method === "session/resume") &&
      code === -32002
    ) {
      recovery =
        "The saved session could not be opened. Reconnecting will not recreate a missing session. Contact the site administrator to check session storage and include the diagnostic code below; your chat history has been kept.";
    } else if (
      code === -32602 &&
      (method === "session/new" ||
        method === "session/load" ||
        method === "session/resume") &&
      typeof data?.cwd === "string"
    ) {
      recovery =
        "The working directory is unavailable. Use the folder control to select an existing project directory, then retry.";
    } else if (
      method === "session/prompt" &&
      (data?.errorKind === "server_error" || data?.errorKind === "overloaded")
    ) {
      // Claude Code has already retried by itself, for a few minutes. Only its
      // last request failed: the turn may have run tools before that, so the
      // whole message must not simply be sent again.
      recovery =
        "This was a temporary problem. Check the agent activity to see what finished. Wait a minute, then ask the agent to continue from there. If it keeps happening, report it to the site administrator with the diagnostic code below.";
    } else if (
      method === "session/set_mode" ||
      method === "session/set_config_option"
    ) {
      recovery =
        "Open agent settings, reload the available choices, and select a supported value.";
    } else {
      recovery =
        code === -32602 || code === -32601
          ? "The installed integration rejected the request. Ask the site administrator to update the agent runtime and include the diagnostic code below."
          : method === "session/prompt" || method === "session/fork"
            ? "Check the agent activity before trying again. If this persists, report this error to the site administrator with the diagnostic code below."
            : "Contact the site administrator to check the agent runtime and include the diagnostic code below.";
    }
    // Protocol messages/data may contain credentials or arbitrary process output.
    // Only expose our operation name, numeric code, and fixed recovery guidance.
    return `${agent} could not ${REQUEST_ACTIONS[method]}. ${recovery} (ACP ${method}, code ${code})`;
  }

  async open(sessionId?: string): Promise<NewSessionResponse> {
    this.assertRuntimeOpen();
    if (this.session || this.active || this.opening)
      throw Error("ACP session is already open or opening");
    this.opening = true;
    try {
      // A subscription session may have been resumed from the former
      // isolated controller, whose instructions it still holds.
      const instructions =
        this.subscription() && harnessHasSessionGuidance(this.binding.profile)
          ? harnessProjectSessionInstructions()
          : "";
      this.instructionsUpdate = undefined;
      // A subscription agent in the project needs its route pinned (see
      // HarnessProcess.pinnedSettingsEnv): without it, refuse to start.
      if (
        this.subscription() &&
        !this.process.pinnedSettingsEnv?.ANTHROPIC_BASE_URL
      )
        throw new HarnessError(
          "unsupported",
          "This Claude subscription session has no pinned relay route",
        );
      const params = {
        cwd: this.binding.profile.cwd,
        mcpServers: [],
        // A subscription session is configured like an API-key one: only
        // the credential differs.
        ...(this.binding.credential.mode === "account-api-key" ||
        this.subscription()
          ? {
              _meta: claudeAccountApiKeySessionMeta(
                harnessHasSessionGuidance(this.binding.profile)
                  ? harnessSessionGuidance()
                  : undefined,
                this.process.pinnedSettingsEnv,
              ),
            }
          : harnessHasSessionGuidance(this.binding.profile)
            ? {
                _meta: {
                  systemPrompt: { append: harnessSessionGuidance() },
                },
              }
            : {}),
      };
      if (sessionId) {
        // session/load replays the whole saved history as updates before it
        // answers, and onUpdate ignores that phase. session/resume restores the
        // same session without the replay, so prefer it whenever the agent
        // offers it: a long conversation then resumes in constant time.
        const resume =
          !!this.info.agentCapabilities?.sessionCapabilities?.resume;
        if (!resume && !this.info.agentCapabilities?.loadSession)
          throw new HarnessError(
            "unsupported",
            "Harness cannot resume sessions",
          );
        const loaded = resume
          ? await this.request(
              this.connection.resumeSession({ ...params, sessionId }),
              "session/resume",
            )
          : await this.request(
              this.connection.loadSession({ ...params, sessionId }),
              "session/load",
            );
        this.session = { ...loaded, sessionId };
      } else {
        this.session = await this.request(
          this.connection.newSession(params),
          "session/new",
        );
      }
      await this.checkInstructions(instructions, !!sessionId);
      if (sessionId) await this.checkOpenTurn(sessionId);
      return structuredClone(this.session);
    } finally {
      this.opening = false;
    }
  }

  /**
   * A resumed Claude Code session keeps the system prompt it started with,
   * so CoCalc's instructions (and its skill) there can be out of date. Note
   * whether they are, to send the current ones with the next turn.
   */
  private async checkInstructions(instructions: string, resumed: boolean) {
    const store = this.process.sessionInstructions;
    const sessionId = this.session?.sessionId;
    if (!store || !instructions || !sessionId) return;
    const version = createHash("sha256").update(instructions).digest("hex");
    if (!resumed) {
      // A new session starts with the current instructions.
      try {
        await store.set(sessionId, version);
      } catch {
        // Best effort: a later resume just sends them again.
      }
      return;
    }
    let stored: string | undefined;
    try {
      stored = await store.get(sessionId);
    } catch {
      // Unreadable is unknown: sending them again is the safe mistake.
    }
    // Unknown (a session from before this was recorded) or older.
    if (stored !== version)
      this.instructionsUpdate = { text: instructions, version };
  }

  private async markOpenTurn(sessionId: string, turn?: SessionOpenTurn) {
    const store = this.process.sessionOpenTurns;
    this.turnMarked = turn !== undefined;
    if (!store) return;
    try {
      await (turn ? store.set(sessionId, turn) : store.close(sessionId));
    } catch {
      // Best effort: at worst a later resume says nothing, or says it once
      // more.
    }
  }

  /** Note whether the resumed session's previous process stopped mid-turn. */
  private async checkOpenTurn(sessionId: string) {
    try {
      this.interruptedTurn =
        await this.process.sessionOpenTurns?.get(sessionId);
    } catch {
      // Unknown: say nothing rather than claim an interruption.
      this.interruptedTurn = undefined;
    }
  }

  /**
   * The agent cancelled its turn. Did its program end by itself? One that
   * gets SIGTERM ends in an orderly way: it cancels its turn, which looks
   * exactly like a person's Stop, and exits. False if somebody asked for the
   * cancel, if CoCalc ends this agent, or if the agent is still there.
   */
  private async endedByItself(): Promise<boolean> {
    // (dispose() without a failure is CoCalc's own)
    const asked = () => this.canceled || (this.disposed && !this.failure);
    if (asked()) return false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const gone = await Promise.race([
      this.process.closed.then(
        () => true,
        () => true,
      ),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(
          () => resolve(false),
          Math.min(this.timeoutMs, AGENT_END_WAIT_MS),
        );
      }),
    ]);
    clearTimeout(timer);
    return gone && !asked();
  }

  async prompt(
    text: string,
    listener: (event: HarnessEvent) => Promise<void>,
    images: readonly AcpImageAttachment[] = [],
    beforeSend?: () => Promise<void>,
  ): Promise<{ stopReason: StopReason; models: AgentTurnModelUsage[] }> {
    this.assertRuntimeOpen();
    if (!this.session || this.active || this.configuring)
      throw Error("ACP session must be idle and open");
    if (
      typeof text !== "string" ||
      !text.trim() ||
      Buffer.byteLength(text) > ACP_MAX_PROMPT_BYTES
    )
      throw Error("Invalid ACP prompt size");
    assertValidImages(images);
    const update = this.instructionsUpdate;
    // Not before a native command (e.g. /compact), which must come first.
    const native = /^\s*\/\w+/.test(text);
    const interrupted = native ? undefined : this.interruptedTurn;
    const updated = native
      ? text
      : `${interrupted ? interruptedTurnPrompt(interrupted) : ""}${
          update ? instructionsUpdatePrompt(update.text) : ""
        }${text}`;
    const sent =
      Buffer.byteLength(updated) <= ACP_MAX_PROMPT_BYTES ? updated : text;
    const params = {
      sessionId: this.session.sessionId,
      prompt: promptBlocks(sent, images),
    };
    // Reject before handing the request to the SDK or granting tool execution.
    // Reserve space for the SDK's JSON-RPC method, ID and envelope.
    if (
      Buffer.byteLength(JSON.stringify(params)) >
      ACP_MAX_OUTBOUND_FRAME_BYTES - 1024
    )
      throw new HarnessError(
        "rejected",
        "ACP prompt exceeds the outgoing message limit",
      );
    this.active = true;
    this.canceled = false;
    this.listener = listener;
    try {
      if (this.subscription()) await this.verifySubscriptionIdentity();
      await beforeSend?.();
      if (this.canceled || this.disposed || this.failure)
        throw new HarnessError(
          "rejected",
          "ACP prompt interrupted before submission",
        );
      // Until the agent ends this turn: a process that stops before then
      // leaves the mark for the session's next resume (checkOpenTurn).
      await this.markOpenTurn(params.sessionId, "open");
      const startedAt = Date.now();
      const result = await this.request(
        this.connection.prompt(params),
        "session/prompt",
        true,
      );
      if (result.stopReason === "cancelled" && (await this.endedByItself())) {
        // Cut off, not ended: the session's next turn is told so.
        await this.markOpenTurn(params.sessionId, "ended");
        await this.output.catch(() => {});
        const diagnosticId = this.recordFailure(
          Error("ACP agent ended during a turn"),
          "session/prompt",
          startedAt,
          false,
        );
        throw new HarnessError(
          "outcome_unknown",
          `${this.agentName()}'s program ended while it was working. [Diagnostic ID: ${diagnosticId}]`,
          false,
          true,
        );
      }
      // The agent ended the turn (also when it was cancelled on request).
      await this.markOpenTurn(params.sessionId);
      if (interrupted && sent !== text) this.interruptedTurn = undefined;
      await this.request(this.output, "session/prompt", true);
      if (update && sent !== text) {
        // The session has them now; a failed turn sends them again.
        this.instructionsUpdate = undefined;
        try {
          await this.process.sessionInstructions?.set(
            params.sessionId,
            update.version,
          );
        } catch {
          // Best effort: they are sent again on a later resume.
        }
      }
      if (this.failure)
        throw new HarnessError(
          "outcome_unknown",
          "ACP output could not be persisted",
        );
      return {
        stopReason: result.stopReason,
        // What the turn used, by model (claude-agent-acp's quota metadata).
        models: claudeTurnModelUsage(result),
      };
    } finally {
      if (this.cancelTimer) clearTimeout(this.cancelTimer);
      this.cancelTimer = undefined;
      this.active = false;
      this.turnMarked = false;
      this.listener = undefined;
    }
  }

  /**
   * Whether the host, asked now for this turn, resolves this binding's
   * subscription credential behind the in-project relay. Only a subscription
   * agent run in the project can pass; anything unclear is false.
   */
  private inProjectHostCheck(): boolean {
    return (
      typeof this.process.hostSubscriptionIdentity === "function" &&
      this.process.subscriptionAuth === "oauth-token"
    );
  }

  private async hostIdentityForThisTurn(): Promise<boolean> {
    const read = this.process.hostSubscriptionIdentity;
    if (typeof read !== "function" || !this.inProjectHostCheck()) return false;
    const credentialId = (
      this.binding.credential as { credentialId?: unknown } | undefined
    )?.credentialId;
    if (typeof credentialId !== "string" || !credentialId) return false;
    const nonce = randomUUID();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const proof = await Promise.race([
        read.call(this.process, { nonce }),
        new Promise<undefined>((resolve) => {
          timer = setTimeout(
            () => resolve(undefined),
            HOST_SUBSCRIPTION_PROOF_TIMEOUT_MS,
          );
        }),
      ]);
      return (
        proof != null &&
        proof.kind === "in-project-relay" &&
        proof.projectId === this.binding.projectId &&
        proof.accountId === this.binding.accountId &&
        proof.credentialId === credentialId &&
        proof.nonce === nonce
      );
    } catch {
      return false;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async verifySubscriptionIdentity(): Promise<void> {
    // The adapter's initial identity probe is asynchronous and can finish
    // after session/new. Reserve the turn, but do not send it or enable tools.
    if (this.authStatus == null) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => done(), Math.min(this.timeoutMs, 6_000));
        const done = () => {
          clearTimeout(timer);
          this.finishAuthWait = undefined;
          resolve();
        };
        this.finishAuthWait = done;
      });
    }
    if (this.canceled || this.disposed || this.failure)
      throw new HarnessError(
        "unavailable",
        "Claude startup was interrupted. No message was sent.",
      );
    // A subscription agent run in the project: every turn needs the host's
    // proof that it holds this binding's credential now. The agent's own
    // read goes to Anthropic directly, not through the relay, and a failed or
    // slow read reports nothing, so silence passes with the proof.
    if (this.inProjectHostCheck()) {
      const proven = await this.hostIdentityForThisTurn();
      if (this.canceled || this.disposed || this.failure)
        throw new HarnessError(
          "unavailable",
          "Claude startup was interrupted. No message was sent.",
        );
      if (!proven)
        throw new HarnessError(
          "unavailable",
          "Your Claude subscription could not be verified for this turn. No message was sent or billed. Retry; if this persists, reconnect in Claude settings.",
        );
      // With the relay's token the agent reports nothing or "none". An
      // "account" (from config in the project, say) is only what it
      // reports: billing goes through the relay with the host's credential.
      // A billing method of its own (an API key, a gateway, ...) is refused.
      const kind = (this.authStatus as { kind?: unknown } | undefined)?.kind;
      if (this.authStatus == null || kind === "none" || kind === "account")
        return;
      throw new HarnessError(
        "rejected",
        "Claude reported a different billing method instead of your subscription. Open Claude settings and reconnect the selected subscription. No message was sent or billed.",
      );
    }
    if (isClaudeSubscriptionStatus(this.authStatus)) return;
    // A token-authenticated agent reports no plan, so the adapter says
    // "none" (or an account). Any other billing method is still refused.
    if (this.process.subscriptionAuth === "oauth-token") {
      const kind = (this.authStatus as { kind?: unknown } | undefined)?.kind;
      if (kind === "none" || kind === "account") return;
    }
    const status = this.authStatus as
      | { kind?: string; account?: { plan?: unknown } }
      | undefined;
    let message: string;
    if (status?.kind === "none")
      message =
        "Claude is not signed in. Open Claude settings and choose Reconnect Claude. Your conversation is preserved.";
    else if (
      status?.kind === "account" &&
      typeof status.account?.plan === "string" &&
      status.account.plan.trim()
    )
      message = CLAUDE_SUBSCRIPTION_PLAN_ERROR;
    else if (["api_key", "gateway", "external"].includes(status?.kind ?? ""))
      message =
        "Claude reported a different billing method instead of your subscription. Open Claude settings and reconnect the selected subscription. No message was sent or billed.";
    else
      message =
        "Claude has not reported a verifiable subscription identity yet. No message was sent or billed. Retry; if this persists, reconnect in Claude settings or contact the site administrator.";
    throw new HarnessError(
      status == null ? "unavailable" : "rejected",
      message,
    );
  }

  /** Only inject into a running prompt; never let an idle steer start a detached turn. */
  async steer(
    text: string,
    images: readonly AcpImageAttachment[] = [],
  ): Promise<"injected" | "idle"> {
    if (
      !this.supportsSteering ||
      !this.active ||
      !this.session ||
      this.finishAuthWait
    )
      return "idle";
    if (
      typeof text !== "string" ||
      !text.trim() ||
      Buffer.byteLength(text) > 512 * 1024
    )
      throw Error("Invalid ACP guidance size");
    assertValidImages(images);
    const params = {
      sessionId: this.session.sessionId,
      prompt: promptBlocks(text, images),
      _meta: { steering: { idleBehavior: "promptRequired" } },
    };
    if (
      Buffer.byteLength(JSON.stringify(params)) >
      ACP_MAX_OUTBOUND_FRAME_BYTES - 1024
    )
      throw new HarnessError(
        "rejected",
        "ACP guidance exceeds the outgoing message limit",
      );
    const response = (await this.request(
      this.connection.extMethod("_session/steering", params),
      "session/steering",
      true,
    )) as { outcome?: string };
    if (response.outcome === "injected") return "injected";
    if (response.outcome === "promptRequired") return "idle";
    throw new HarnessError("outcome_unknown", "Unexpected ACP guidance result");
  }

  private onUpdate(notification: SessionNotification): Promise<void> {
    if (!this.session) return Promise.resolve();
    if (notification.sessionId !== this.session.sessionId) {
      this.fail(Error("ACP update has wrong session"));
      return Promise.resolve();
    }
    const update = notification.update;
    if (update.sessionUpdate === "config_option_update") {
      this.session.configOptions = update.configOptions;
    } else if (
      update.sessionUpdate === "current_mode_update" &&
      this.session.modes
    ) {
      this.session.modes.currentModeId = update.currentModeId;
    }
    if (!this.active) return Promise.resolve();
    if (
      (update.sessionUpdate === "agent_message_chunk" ||
        update.sessionUpdate === "agent_thought_chunk") &&
      update.content.type === "text" &&
      // A subagent's own text belongs to its Agent call (as activity), never
      // to the reply. claude-agent-acp keeps it inside the call for AIR
      // clients today; this guards against adapters that stream it.
      claudeParentToolUseId(update) === undefined
    ) {
      return this.emit({
        type:
          update.sessionUpdate === "agent_message_chunk"
            ? "message"
            : "thinking",
        text: update.content.text,
        messageId: update.messageId ?? undefined,
      });
    }
    return this.emit({ type: "update", update });
  }

  private onSdkMessage(params: Record<string, unknown>): Promise<void> {
    if (!this.active || params.sessionId !== this.session?.sessionId)
      return Promise.resolve();
    const retry = harnessRetry(params.message);
    return retry ? this.emit({ type: "retry", ...retry }) : Promise.resolve();
  }

  private emit(event: HarnessEvent): Promise<void> {
    const bytes = Buffer.byteLength(JSON.stringify(event));
    if (this.pendingBytes + bytes > 4 * 1024 * 1024) {
      this.fail(Error("ACP output consumer exceeded buffer limit"));
      return Promise.resolve();
    }
    this.pendingBytes += bytes;
    const listener = this.listener;
    this.output = this.output.then(async () => {
      try {
        if (!this.failure) await listener?.(event);
      } catch {
        this.fail(Error("ACP output consumer failed"));
      } finally {
        this.pendingBytes -= bytes;
      }
    });
    return this.output;
  }

  private async permission(
    request: RequestPermissionRequest,
  ): Promise<RequestPermissionResponse> {
    if (
      !this.active ||
      this.canceled ||
      this.disposed ||
      request.sessionId !== this.session?.sessionId
    ) {
      return { outcome: { outcome: "cancelled" } };
    }
    const option = request.options.find(({ kind }) => kind === "allow_once");
    await this.emit({
      type: "permission",
      toolCallId: request.toolCall.toolCallId,
      outcome: option ? "allowed" : "cancelled",
    });
    // Cancellation can arrive while persistence of the permission event is pending.
    if (!option || this.canceled || this.disposed)
      return { outcome: { outcome: "cancelled" } };
    return { outcome: { outcome: "selected", optionId: option.optionId } };
  }

  // Questions never block the turn: the handler posts them to the person
  // and the agent gets QUESTION_POSTED_NOTICE at once. The person's answer
  // arrives later as a new message (or as guidance to a running turn).
  private async question(
    request: CreateElicitationRequest,
  ): Promise<CreateElicitationResponse> {
    if (!this.questionHandler || !this.active || this.canceled || this.disposed)
      throw new HarnessError(
        "unsupported",
        "ACP task questions are unavailable",
      );
    const form = harnessQuestionForm(request);
    if (form.sessionId !== this.session?.sessionId)
      throw new HarnessError("rejected", "ACP question has wrong session");
    try {
      await this.questionHandler(form.questions);
    } catch {
      throw new HarnessError(
        "rejected",
        "ACP task question could not be posted",
      );
    }
    return form.posted();
  }

  async cancel(): Promise<void> {
    if (!this.active || !this.session) return;
    this.canceled = true;
    this.finishAuthWait?.();
    this.cancelTimer ??= setTimeout(
      () => this.fail(Error("ACP cancellation was not confirmed")),
      this.timeoutMs,
    );
    // Cleared once the agent confirms it.
    if (this.turnMarked)
      await this.markOpenTurn(this.session.sessionId, "stopped");
    await this.request(
      this.connection.cancel({ sessionId: this.session.sessionId }),
      "session/cancel",
    );
  }

  /** See HarnessProcess.hasBackgroundWork; false once disposed. */
  async hasBackgroundWork(): Promise<boolean> {
    if (this.disposed || !this.process.hasBackgroundWork) return false;
    return await this.process.hasBackgroundWork();
  }

  dispose(): Promise<void> {
    if (this.shutdown) return this.shutdown;
    this.stderrDiagnostics.seal();
    this.disposed = true;
    this.finishAuthWait?.();
    if (this.cancelTimer) clearTimeout(this.cancelTimer);
    this.process.stdin.destroy();
    this.process.stdout.destroy();
    this.process.stderr.destroy();
    this.shutdown = Promise.resolve()
      .then(() => this.process.stop())
      .catch((error) => {
        // Keep inference disabled, but allow a later cleanup attempt to retry
        // transient container-removal failures instead of caching rejection.
        this.shutdown = undefined;
        throw error;
      });
    return this.shutdown;
  }
}
