import {
  AcpHarnessClient,
  HarnessError,
  disposeFailedHarness,
} from "./harness-client";
import type { HarnessBinding, HarnessLauncher } from "./harness-client";
import type {
  AcpAgent,
  AcpEvaluateRequest,
  AcpSteerRequest,
  AcpSteerResult,
} from "./types";
import {
  parseAcpHarnessCredential,
  parseAcpHarnessProfile,
} from "@cocalc/util/ai/runtime";
import { randomUUID } from "node:crypto";
import getLogger from "@cocalc/backend/logger";
import { isQualifiedClaudeCodeProfile } from "@cocalc/util/ai/qualified-harnesses";
import {
  harnessHasSessionGuidance,
  harnessPrompt,
  joinTurnContext,
} from "./harness-context";
import { takeRateLimit } from "./harness-rate-limit";
import { ClaudeSubagentTracker } from "./claude-subagents";
import {
  turnFailureFromRateLimit,
  turnFailureOf,
  withTurnFailure,
  type TurnFailure,
} from "@cocalc/conat/ai/acp/turn-outcome";
import { assertSameTurnPrincipal } from "./turn-principal";
import type {
  CodexAttentionContext,
  CodexAttentionHandler,
} from "./codex-project";
import {
  countLeadingChars,
  countTrailingChars,
} from "@cocalc/util/linear-text";
import { hasBlobImageReference } from "./blob-image-reference";
import { recordAgentTurnUsage } from "./turn-usage";
import type { AgentTurnModelUsage } from "@cocalc/util/ai/agent-turn-usage";

const logger = getLogger("ai:acp:harness-agent");

/** One admitted conversation binding. The service must authorize each evaluation. */
export class HarnessAgent implements AcpAgent {
  private client?: AcpHarnessClient;
  private busy = false;
  private closed = false;
  private interrupted = false;
  private binding: HarnessBinding;
  private conversation: { path: string; threadId: string };
  private attentionContext?: CodexAttentionContext;
  // Claude said this turn's credential is out (its rate_limit_event), so a
  // failure of this turn is that limit, not a generic error.
  private limitRejection?: TurnFailure;

  constructor(
    binding: HarnessBinding,
    conversation: { path: string; threadId: string },
    private readonly launch: HarnessLauncher,
    private readonly attention?: CodexAttentionHandler,
    private readonly validateAuthority?: (
      binding: HarnessBinding,
    ) => Promise<void>,
    private readonly recordRateLimit?: (
      binding: HarnessBinding,
      rateLimit: unknown,
    ) => void,
  ) {
    this.binding = {
      ...binding,
      profile: parseAcpHarnessProfile(binding.profile),
      credential: parseAcpHarnessCredential(
        binding.credential,
        binding.profile,
      ),
    };
    this.conversation = { ...conversation };
    if (!conversation.path || !conversation.threadId)
      throw Error("ACP conversation binding is required");
  }

  /** What the turn used, for usage by agent; never fails the turn. */
  private recordUsage(
    request: AcpEvaluateRequest,
    result: { stopReason: string; models: AgentTurnModelUsage[] },
    startedAt: number,
  ): void {
    // Project-configured ACP agents report no comparable usage.
    if (this.binding.profile.id !== "claude-code") return;
    const credential = this.binding.credential;
    recordAgentTurnUsage(request.account_id, {
      project_id: this.binding.projectId,
      path: this.conversation.path,
      thread_id: this.conversation.threadId,
      provider: "claude",
      payment: credential.mode,
      ...("credentialId" in credential
        ? { credential_id: credential.credentialId }
        : {}),
      ...(request.harness_pool ? { pool: true } : {}),
      models: result.models,
      started_at: startedAt,
      ended_at: Date.now(),
      outcome:
        result.stopReason === "end_turn"
          ? "completed"
          : result.stopReason === "cancelled"
            ? "interrupted"
            : "failed",
    });
  }

  async evaluate(request: AcpEvaluateRequest): Promise<void> {
    if (
      request.project_id !== this.binding.projectId ||
      request.account_id !== this.binding.accountId ||
      request.chat?.project_id !== this.binding.projectId ||
      request.chat?.path !== this.conversation.path ||
      request.chat?.thread_id !== this.conversation.threadId
    )
      throw Error("ACP conversation binding mismatch");
    if (this.closed || this.busy) throw Error("ACP conversation is not idle");
    const credential = parseAcpHarnessCredential(
      request.harness_credential,
      this.binding.profile,
    );
    if (JSON.stringify(credential) !== JSON.stringify(this.binding.credential))
      throw Error("ACP credential binding mismatch");
    const unsupported = [
      request.local_images?.length && "local image paths (local_images)",
      request.config &&
        Object.keys(request.config).length &&
        "Codex settings (config)",
      request.runtime_env &&
        Object.keys(request.runtime_env).length &&
        "environment overrides (runtime_env)",
      request.mentionReferences?.length &&
        "agent @mention references (mentionReferences)",
      request.readPendingGoal && "Codex goals (readPendingGoal)",
    ].filter(Boolean);
    if (unsupported.length)
      throw new HarnessError(
        "unsupported",
        `${this.binding.profile.id === "claude-code" ? "Claude" : "ACP agent"} turns cannot use ${unsupported.join(", ")}`,
      );
    if (
      this.client &&
      request.session_id &&
      request.session_id !== this.client.sessionId
    )
      throw Error("ACP native session binding mismatch");

    this.busy = true;
    this.limitRejection = undefined;
    this.interrupted = false;
    // The client whose CoCalc connector credential this turn issued.
    let connectorClient: AcpHarnessClient | undefined;
    let connectorContext: string | undefined;
    // Claude subagents seen this turn; a failed turn still ends them.
    const subagents = new ClaudeSubagentTracker();
    try {
      await this.validateAuthority?.(this.binding);
      // The service preserves the authoritative empty reset marker. Missing
      // IDs can be sync lag; only an explicit reset retires a retained client.
      if (request.session_id === "" && this.client) {
        await this.client.dispose();
        this.client = undefined;
      }
      if (this.closed)
        throw Error("ACP conversation was disposed during reset");
      if (!this.client) {
        const client = await AcpHarnessClient.start(
          this.binding,
          (binding) => this.launch(binding, request.session_id),
          30_000,
          this.attention
            ? async (questions) => {
                // Post the question and return: the answer arrives later as
                // a new message, or as guidance to this turn if it still runs.
                const context = this.attentionContext;
                if (!context) throw Error("ACP attention is unavailable");
                await this.attention!.createAsyncQuestion({
                  itemId: randomUUID(),
                  questions,
                  context,
                });
              }
            : undefined,
        );
        this.client = client;
        // Disposal may race with launch/initialization.
        if (this.closed) {
          await client.dispose();
          throw Error("ACP conversation was disposed during startup");
        }
        await client.open(request.session_id);
      }
      const client = this.client;
      this.attentionContext = {
        projectId: request.project_id,
        accountId: request.account_id,
        chat: { ...request.chat, harness_session_id: client.sessionId! },
        threadId: client.sessionId!,
        turnId: `acp-${randomUUID()}`,
        stream: request.stream,
      };
      const publishControls = () =>
        request.stream({
          type: "event",
          event: {
            type: "harness",
            source: "acp",
            kind: "controls",
            data: {
              profile: this.binding.profile,
              controls: client.controls,
            },
          },
        });
      try {
        await client.configure(request.runtime?.settings ?? {});
      } catch (error) {
        // A different credential or model can invalidate saved choices. Publish
        // the live catalog even on failure so the user can repair the selection.
        await publishControls();
        throw error;
      }
      let activityText = "";
      let finalResponse = "";
      let lastMessageId: string | undefined;
      let lastThoughtId: string | undefined;
      let toolBoundary = false;
      if (this.interrupted)
        throw new HarnessError(
          "rejected",
          "ACP prompt interrupted before submission",
        );
      if (request.chat && isQualifiedClaudeCodeProfile(this.binding.profile)) {
        // The agent's scoped CoCalc connector credential lives only as long
        // as this turn (as for Codex); it is revoked in finally. Only the
        // qualified Claude Code harness is trusted with it.
        connectorClient = client;
        connectorContext =
          (await client.beginConnectorTurn(request.chat)) || undefined;
      }
      const promptStarted = Date.now();
      const result = await client.prompt(
        harnessPrompt(
          {
            ...request,
            agent_memory_context: joinTurnContext(
              request.agent_memory_context,
              connectorContext,
            ),
          },
          {
            inlineSessionGuidance: !harnessHasSessionGuidance(
              this.binding.profile,
            ),
          },
        ),
        async (event) => {
          if (event.type === "message") {
            if (!event.text) return;
            const messageId = event.messageId || undefined;
            // ACP chunks are token deltas, not paragraphs. Prefer explicit
            // message IDs; use tool boundaries only when an ID is unavailable.
            const newMessage =
              messageId && lastMessageId
                ? messageId !== lastMessageId
                : toolBoundary;
            let text = event.text;
            if (newMessage && activityText) {
              const trailing = countTrailingChars(activityText, "\n");
              const leading = countLeadingChars(text, "\n");
              text = "\n".repeat(Math.max(0, 2 - trailing - leading)) + text;
            }
            lastMessageId =
              messageId ?? (newMessage ? undefined : lastMessageId);
            toolBoundary = false;
            if (
              Buffer.byteLength(activityText) + Buffer.byteLength(text) >
              4 * 1024 * 1024
            )
              throw Error("ACP response exceeds persistence limit");
            activityText += text;
            // Activity keeps all commentary; the summary is the last assistant
            // message, not the whole turn. Do not copy activity-only separators.
            if (newMessage) finalResponse = "";
            finalResponse += event.text;
            await request.stream({
              type: "event",
              event: { type: "message", text, delta: true },
            });
          } else if (event.type === "thinking") {
            // Token deltas, like the message's; the blank line between two
            // thoughts is put into the text.
            const thoughtId = event.messageId || undefined;
            const newThought =
              thoughtId && lastThoughtId && thoughtId !== lastThoughtId;
            lastThoughtId = thoughtId ?? lastThoughtId;
            await request.stream({
              type: "event",
              event: {
                type: "thinking",
                text: newThought ? `\n\n${event.text}` : event.text,
                delta: true,
              },
            });
          } else {
            if (
              event.type === "permission" ||
              (event.type === "update" &&
                (event.update.sessionUpdate === "tool_call" ||
                  event.update.sessionUpdate === "tool_call_update"))
            )
              toolBoundary = true;
            let data: object = { ...event };
            if (event.type === "update") {
              const { update, rateLimit } = takeRateLimit(event.update);
              data = { ...update };
              if (rateLimit !== undefined) {
                const credential = this.binding.credential;
                // The latest report counts: a later "allowed" lifts it.
                this.limitRejection = turnFailureFromRateLimit(
                  rateLimit,
                  "credentialId" in credential
                    ? credential.credentialId
                    : undefined,
                );
                try {
                  this.recordRateLimit?.(this.binding, rateLimit);
                } catch (error) {
                  logger.debug("rate limit not recorded", {
                    error: `${error}`,
                  });
                }
              }
            }
            await request.stream({
              type: "event",
              event: {
                type: "harness",
                source: "acp",
                kind: event.type,
                data: data as Record<string, unknown>,
              },
            });
            const subagent =
              event.type === "update" ? subagents.observe(data) : undefined;
            if (subagent)
              await request.stream({ type: "event", event: subagent });
          }
        },
        request.image_attachments ?? [],
        async () => {
          // Do not persist an empty native session when preflight/sign-in fails:
          // Claude does not create its resumable transcript until a prompt runs.
          await request.stream({
            type: "status",
            state: "running",
            threadId: client.sessionId,
          });
          await publishControls();
          if (this.interrupted)
            throw new HarnessError(
              "rejected",
              "ACP prompt interrupted before submission",
            );
        },
      );
      this.recordUsage(request, result, promptStarted);
      await publishControls();
      await request.stream({
        type: "event",
        event: {
          type: "harness",
          source: "acp",
          kind: "stop",
          data: { stopReason: result.stopReason },
        },
      });
      for (const subagent of subagents.finish(result.stopReason))
        await request.stream({ type: "event", event: subagent });
      if (result.stopReason !== "end_turn") {
        throw new HarnessError(
          "rejected",
          `ACP prompt stopped: ${result.stopReason}`,
        );
      }
      // Finalize pending attention before publishing a successful completion.
      await this.attention?.runtimeClosed?.(this.attentionContext);
      if (this.interrupted)
        throw new HarnessError(
          "outcome_unknown",
          "ACP prompt completed after interruption was requested; cancellation was not confirmed",
        );
      await request.stream({
        type: "summary",
        finalResponse,
        threadId: client.sessionId,
        // Where a copy made while a later turn runs ends: this turn's last
        // assistant message.
        ...(lastMessageId ? { lastMessageId } : {}),
      });
    } catch (error) {
      // Subagents the turn started must not stay "working" after it failed.
      for (const subagent of subagents.finish(
        this.interrupted ? "cancelled" : undefined,
      ))
        try {
          await request.stream({ type: "event", event: subagent });
        } catch {
          // best effort: the turn is failing anyway
        }
      // What the error itself says counts first (a refused sign-in).
      if (this.limitRejection && !turnFailureOf(error))
        withTurnFailure(error, this.limitRejection);
      // Never silently start a fresh native session after an ambiguous failure.
      return await disposeFailedHarness(error, () => this.dispose());
    } finally {
      await connectorClient?.endConnectorTurn().catch((error) => {
        logger.warn("managed CoCalc connector revocation unconfirmed", {
          error: `${error}`,
        });
      });
      this.attentionContext = undefined;
      this.limitRejection = undefined;
      this.busy = false;
    }
  }

  hasRunningTurn(threadId: string): boolean {
    return this.busy && threadId === this.client?.sessionId;
  }

  async steer(
    threadId: string,
    request: AcpSteerRequest,
  ): Promise<AcpSteerResult> {
    if (request.session_id != null && request.session_id !== threadId)
      return { state: "missing" };
    if (threadId !== this.client?.sessionId) return { state: "missing" };
    assertSameTurnPrincipal(this.binding.accountId, request.account_id);
    if (
      request.project_id !== this.binding.projectId ||
      request.chat.project_id !== this.binding.projectId ||
      request.chat.path !== this.conversation.path ||
      request.chat.thread_id !== this.conversation.threadId
    )
      throw Object.assign(Error("ACP guidance conversation mismatch"), {
        code: "principal_mismatch",
      });
    if (
      !this.busy ||
      this.closed ||
      !this.client?.running ||
      !this.client.supportsSteering ||
      request.local_images?.length ||
      // Images arrive as image_attachments, with their references rewritten;
      // a remaining blob reference was not materialized.
      hasBlobImageReference(request.prompt)
    )
      return { state: "not_steerable", threadId };
    await this.validateAuthority?.(this.binding);
    const outcome = await this.client.steer(
      request.prompt,
      request.image_attachments ?? [],
    );
    return {
      state: outcome === "injected" ? "steered" : "not_steerable",
      threadId,
    };
  }

  async interruptOutstanding(threadId: string): Promise<boolean> {
    if (!this.hasRunningTurn(threadId)) return false;
    this.interrupted = true;
    await this.client!.cancel();
    return true;
  }

  async hasBackgroundWork(): Promise<boolean> {
    if (this.closed || !this.client) return false;
    return await this.client.hasBackgroundWork();
  }

  async dispose(): Promise<void> {
    this.closed = true;
    try {
      await this.client?.dispose();
    } finally {
      await this.attention?.runtimeClosed?.(this.attentionContext);
    }
  }
}
