/*
 *  This file is part of CoCalc: Copyright © 2026, SageMath, Inc.
 *  License: MS-RSL – see https://github.com/sagemathinc/cocalc-ai/blob/master/LICENSE.md
 */

import { createHash, randomBytes } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { ClientRequest } from "node:http";
import getLogger from "@cocalc/backend/logger";
import {
  CredentialAccessError,
  CredentialRevokedError,
  RelayClosedError,
  forwardProviderRequest,
  validateProviderRelayPolicy,
  type ProviderRelayPolicy,
} from "../acp/credential-http-relay";
import {
  computeSiteFundedCodexRequestCost,
  siteFundedCodexFinalRequestHeadroomMicrousd,
  siteFundedCodexMaxRequestBodyBytes,
  siteFundedExtensionThresholdMicrousd,
  siteFundedTurnEndedMessage,
  type SiteFundedCodexPolicy,
  type SiteFundedCodexReservation,
  type SiteFundedCodexUsageEvent,
  type SiteFundedExtend,
  type SiteFundedTurnEndReason,
} from "@cocalc/util/ai/site-funded-codex";
import { siteFundedCodexProxyPorts } from "./site-funded-proxy-port";

export {
  SITE_FUNDED_CODEX_PROXY_PORT_COUNT,
  siteFundedCodexProxyPorts,
} from "./site-funded-proxy-port";

const logger = getLogger("project-host:codex:site-funded-proxy");
const DEFAULT_UPSTREAM_BASE_URL = "https://api.openai.com/v1";
const MAX_PROVIDER_REQUEST_QUEUE_DEPTH = 8;
const UNBILLED_PROVIDER_TOOL_TYPES = new Set([
  "custom",
  "function",
  "local_shell",
]);

export function siteFundedUsageEventId(
  reservationId: string,
  requestSequence: number,
): string {
  const bytes = Buffer.from(
    createHash("sha256")
      .update(`${reservationId}:${requestSequence}`)
      .digest()
      .subarray(0, 16),
  );
  // Version 8 is reserved for application-defined deterministic UUIDs.
  bytes[6] = (bytes[6] & 0x0f) | 0x80;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// Extensions one request may make (each of at most one chunk).
const MAX_EXTENSIONS_PER_REQUEST = 20;
const EXTENSION_UNAVAILABLE =
  "CoCalc could not extend this included Codex turn's funding right now, so it paused the turn. Start a new turn in a minute, or connect your own ChatGPT plan or OpenAI API key.";

type ActiveTurn = {
  reservation: SiteFundedCodexReservation;
  policy: SiteFundedCodexPolicy;
  startedAt: number;
  requestSequence: number;
  costMicrousd: number;
  /** What the turn holds; a rolling reservation grows as it is extended. */
  reservedMicrousd: number;
  extend?: SiteFundedExtend;
  /** The last granted extension. */
  extensionSequence: number;
  /** The hub's reason for refusing more: the turn ends once it uses up what it holds. */
  extensionDenial?: string;
  requestQueueTail: Promise<void>;
  requestQueueDepth: number;
  closed: boolean;
  /** Why the hub ended this turn while it ran. */
  endedMessage?: string;
  blockedReason?: string;
  onUsage: (event: SiteFundedCodexUsageEvent) => Promise<void>;
};

type Session = {
  token: string;
  apiKey: string;
  upstreamBaseUrl: string;
  closed: boolean;
  activeTurn?: ActiveTurn;
  /** Why the last turn stopped being funded, when the hub ended it. */
  endedMessage?: string;
};

export type SiteFundedProxySession = {
  reservationId: string;
  baseUrl: string;
  token: string;
  policy: SiteFundedCodexPolicy;
  activate: (opts: {
    reservation: SiteFundedCodexReservation;
    onUsage: (event: SiteFundedCodexUsageEvent) => Promise<void>;
    extend?: SiteFundedExtend;
  }) => void;
  /** Stops funding the turn; `reason` when the hub ended it while it ran. */
  deactivate: (reservationId: string, reason?: SiteFundedTurnEndReason) => void;
  close: () => void;
};

function jsonResponse(
  response: ServerResponse,
  status: number,
  message: string,
): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(
    JSON.stringify({
      error: {
        message,
        type: "site_funded_codex_policy_error",
      },
    }),
  );
}

/**
 * How a relayed request is refused. Only the hub's own refusal (the credential
 * is gone, or not for this project) is a 403: Claude Code takes that as a
 * failed sign-in and stops. A failed lookup is a 503, which it retries by
 * itself.
 */
function relayRefusal(err: unknown): {
  status: number;
  message: string;
  reason: "revoked" | "access-denied" | "lookup-failed" | "relay-closed";
} {
  if (err instanceof CredentialRevokedError)
    return {
      status: 403,
      message:
        // The Claude adapter asks to sign in again for a 403 only if its text
        // has the word "revoked"; without it nobody is offered to reconnect.
        "The credential selected for this chat is revoked or can no longer be used. Nothing was sent. Reconnect it, or select another one, in the agent settings.",
      reason: "revoked",
    };
  if (err instanceof CredentialAccessError)
    return {
      status: 403,
      message:
        "This project may not use the credential selected for this chat. Nothing was sent. Select another one in the agent settings.",
      reason: "access-denied",
    };
  if (err instanceof RelayClosedError)
    return {
      status: 410,
      message:
        "The agent's turn ended before this request was sent. Nothing was sent.",
      reason: "relay-closed",
    };
  return {
    status: 503,
    message:
      "CoCalc could not check the credential selected for this chat just now. Nothing was sent. This is usually temporary: try again in a minute.",
    reason: "lookup-failed",
  };
}

async function readBody(
  request: IncomingMessage,
  maxBytes: number,
): Promise<Buffer> {
  const tooLarge = () =>
    Object.assign(
      new Error(
        `provider request exceeds CoCalc's ${Math.floor(maxBytes / 1024 / 1024)} MiB safety limit; resize or reduce graphical inputs`,
      ),
      { statusCode: 413 },
    );
  const contentLength = Number(request.headers["content-length"]);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw tooLarge();
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > maxBytes) {
      throw tooLarge();
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

function assertSelfContainedProviderInput(body: any): void {
  for (const field of ["conversation", "previous_response_id", "prompt"]) {
    if (body[field] != null) {
      throw Object.assign(
        new Error(
          `Provider-side '${field}' references are not available in site-funded Codex mode`,
        ),
        { statusCode: 403 },
      );
    }
  }
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const entry of value) visit(entry);
      return;
    }
    if (!value || typeof value !== "object") return;
    const item = value as Record<string, unknown>;
    const type = `${item.type ?? ""}`;
    if (type === "input_image") {
      const imageUrl = `${item.image_url ?? ""}`;
      if (imageUrl && !imageUrl.startsWith("data:")) {
        throw Object.assign(
          new Error(
            "Externally referenced images are not available in site-funded Codex mode",
          ),
          { statusCode: 403 },
        );
      }
    }
    if (
      type === "input_file" &&
      (item.file_id != null || item.file_url != null)
    ) {
      throw Object.assign(
        new Error(
          "Provider-side file references are not available in site-funded Codex mode",
        ),
        { statusCode: 403 },
      );
    }
    for (const entry of Object.values(item)) visit(entry);
  };
  visit(body.input);
}

function usageFromProviderPayload(payload: any): {
  providerRequestId?: string;
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
} | null {
  const response = payload?.response ?? payload;
  const usage = response?.usage;
  if (!usage || typeof usage !== "object") return null;
  const inputDetails =
    usage.input_tokens_details ?? usage.inputTokensDetails ?? {};
  const outputDetails =
    usage.output_tokens_details ?? usage.outputTokensDetails ?? {};
  const number = (value: unknown): number => {
    const parsed = Number(value ?? 0);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
  };
  return {
    providerRequestId:
      typeof response?.id === "string" ? response.id : undefined,
    inputTokens: number(usage.input_tokens ?? usage.inputTokens),
    cachedInputTokens: number(
      inputDetails.cached_tokens ??
        inputDetails.cachedTokens ??
        usage.cached_input_tokens,
    ),
    cacheWriteInputTokens: number(
      inputDetails.cache_write_tokens ??
        inputDetails.cacheWriteTokens ??
        usage.cache_write_tokens ??
        usage.cache_write_input_tokens,
    ),
    outputTokens: number(usage.output_tokens ?? usage.outputTokens),
    reasoningOutputTokens: number(
      outputDetails.reasoning_tokens ??
        outputDetails.reasoningTokens ??
        usage.reasoning_output_tokens,
    ),
  };
}

type ProviderResponseStatus = "completed" | "failed" | "incomplete";

function providerResponseStatus(payload: any): ProviderResponseStatus | null {
  const eventType = `${payload?.type ?? ""}`;
  if (eventType === "response.completed") return "completed";
  if (eventType === "response.failed") return "failed";
  if (eventType === "response.incomplete") return "incomplete";
  const status = `${(payload?.response ?? payload)?.status ?? ""}`;
  return status === "completed" ||
    status === "failed" ||
    status === "incomplete"
    ? status
    : null;
}

function assertAllowedTools(tools: unknown): void {
  if (!Array.isArray(tools)) return;
  const groups = [tools];
  while (groups.length) {
    for (const tool of groups.pop()!) {
      const type = `${tool?.type ?? ""}`.trim();
      // Namespaces group client-executed tools; validate their members too.
      if (type === "namespace" && Array.isArray(tool.tools)) {
        groups.push(tool.tools);
      } else if (!UNBILLED_PROVIDER_TOOL_TYPES.has(type)) {
        throw Object.assign(
          new Error(
            `OpenAI tool '${type || "unknown"}' is not available in site-funded Codex mode`,
          ),
          { statusCode: 403 },
        );
      }
    }
  }
}

/**
 * Before a request of a rolling turn starts: extend the reservation while
 * what is left is below one request's worst case (or half a chunk). A refusal
 * is final; a failure is retried before the next request.
 */
async function fundRequest(turn: ActiveTurn): Promise<void> {
  if (!turn.reservation.rolling || !turn.extend) return;
  if (turn.closed || turn.blockedReason || turn.extensionDenial) return;
  const threshold = siteFundedExtensionThresholdMicrousd(turn.policy);
  // A chunk may be smaller than one request's worst case: keep extending
  // until the turn holds enough, is refused, fails, or stops growing.
  for (let attempt = 0; attempt < MAX_EXTENSIONS_PER_REQUEST; attempt += 1) {
    if (turn.reservedMicrousd - turn.costMicrousd >= threshold) return;
    const sequence = turn.extensionSequence + 1;
    try {
      const result = await turn.extend({
        reservation: turn.reservation,
        sequence,
      });
      if (!result.granted) {
        turn.extensionDenial = result.reason;
        return;
      }
      turn.extensionSequence = sequence;
      const before = turn.reservedMicrousd;
      turn.reservedMicrousd = Math.max(before, result.reservedMicrousd);
      if (turn.reservedMicrousd <= before) break;
    } catch (err) {
      logger.warn(
        "site-funded Codex extension failed; keeping what the turn holds",
        {
          reservationId: turn.reservation.reservationId,
          sequence,
          err: `${err}`,
        },
      );
      return;
    }
  }
  if (turn.reservedMicrousd - turn.costMicrousd >= threshold) return;
  // Still short after every extension one request may make (the hub raises a
  // chunk to a request's worst case, so this means something is off): don't
  // forward the request underfunded.
  throw Object.assign(new Error(EXTENSION_UNAVAILABLE), { statusCode: 403 });
}

function boundedProviderRequest({
  body,
  turn,
}: {
  body: any;
  turn: ActiveTurn;
}): any {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw Object.assign(new Error("provider request must be a JSON object"), {
      statusCode: 400,
    });
  }
  if (turn.closed) {
    throw Object.assign(
      new Error(turn.endedMessage ?? "site-funded Codex turn is closed"),
      { statusCode: 403 },
    );
  }
  if (turn.blockedReason) {
    throw Object.assign(new Error(turn.blockedReason), { statusCode: 403 });
  }
  // A request starts only while the turn holds more than it has spent: it
  // may then overrun what it holds by at most its own cost.
  // The hub never lets a rolling turn hold more than its ceiling less one
  // request's worst case; checked here too, so the ceiling bounds what the
  // turn spends whatever it holds.
  if (
    turn.reservation.rolling &&
    turn.costMicrousd +
      siteFundedCodexFinalRequestHeadroomMicrousd(turn.policy) >
      turn.policy.maxTurnCostMicrousd
  ) {
    throw Object.assign(
      new Error(
        "This included Codex turn reached its cost limit. Start a new turn, or connect your own ChatGPT plan or OpenAI API key.",
      ),
      { statusCode: 403 },
    );
  }
  if (turn.reservation.rolling && turn.costMicrousd >= turn.reservedMicrousd) {
    throw Object.assign(
      new Error(turn.extensionDenial ?? EXTENSION_UNAVAILABLE),
      { statusCode: 403 },
    );
  }
  if (Date.now() - turn.startedAt >= turn.policy.maxTurnDurationMs) {
    throw Object.assign(
      new Error(
        siteFundedTurnEndedMessage({
          reason: "duration",
          maxTurnDurationMs: turn.policy.maxTurnDurationMs,
        }),
      ),
      { statusCode: 403 },
    );
  }
  if (turn.requestSequence >= turn.policy.maxRequestsPerTurn) {
    throw Object.assign(
      new Error(
        "This included Codex turn reached its emergency request limit. Start a new turn, or connect a ChatGPT plan or personal OpenAI API key.",
      ),
      { statusCode: 403 },
    );
  }
  assertSelfContainedProviderInput(body);
  assertAllowedTools(body.tools);
  const requestedOutput = Number(body.max_output_tokens);
  const outputLimit = Math.min(
    turn.policy.maxOutputTokensPerRequest,
    Number.isSafeInteger(requestedOutput) && requestedOutput > 0
      ? requestedOutput
      : turn.policy.maxOutputTokensPerRequest,
  );

  return {
    ...body,
    background: false,
    store: false,
    model: turn.policy.model,
    reasoning: {
      ...(body.reasoning && typeof body.reasoning === "object"
        ? body.reasoning
        : {}),
      effort: turn.policy.reasoning,
    },
    service_tier: "default",
    max_output_tokens: outputLimit,
  };
}

/**
 * A credential relay session on this proxy: requests whose bearer is the
 * session's token go to the provider with the real credential instead (for
 * Claude subscription agents running in the project). It shares the proxy
 * because projects may reach only this host-local port range
 * (site-funded-proxy-port.ts).
 */
export type ProviderRelaySession = {
  /** The base URL a project process uses, without a path. */
  baseUrl: string;
  /** What the process sends as `Authorization: Bearer <token>`. */
  token: string;
  /**
   * A turn starts (the host calls it, never the project): the session is
   * usable again, and is never idle while the turn runs, however long.
   */
  beginTurn(): void;
  /**
   * The turn ended: the session is suspended RELAY_IDLE_MS later, whatever
   * it is used for meanwhile.
   */
  endTurn(): void;
  close(): void;
};

/*
A relay token is a bearer: anyone who obtains it can use the session, from
any project on this host (the proxy listens on host loopback, and pasta or
slirp4netns open each project connection anew from there, so the socket does
not say which project sent it; unmeasured, from reading the network setup).
So between turns a session is suspended RELAY_IDLE_MS after the turn ended:
a hard deadline that requests do not move, so a process the agent left running
cannot keep the session alive. Requests still in flight then are stopped, and
the session refuses every request until the next turn begins. A turn itself
has no time limit (a tool may run for long without a model request, and turns
can be long).
*/
export const RELAY_IDLE_MS = 15 * 60_000;

type RelaySession = {
  policy: ProviderRelayPolicy;
  /** For the log only. */
  credentialId?: string;
  requests: Set<ClientRequest>;
  closed: boolean;
  suspended: boolean;
  /** Between beginTurn and endTurn: never suspended. */
  inTurn: boolean;
  idleMs: number;
  /** Between turns: when the session is suspended. */
  deadline: number;
  timer?: ReturnType<typeof setTimeout>;
  /** Bumped by every turn start and end, so a stale timer does nothing. */
  generation: number;
};

function suspendRelaySession(session: RelaySession): void {
  session.suspended = true;
  for (const request of session.requests) request.destroy();
}

// Between turns: suspend the session idleMs from now, requests or not.
function armRelayDeadline(session: RelaySession): void {
  if (session.timer) clearTimeout(session.timer);
  const generation = ++session.generation;
  session.deadline = Date.now() + session.idleMs;
  session.timer = setTimeout(() => {
    if (session.generation === generation && !session.inTurn)
      suspendRelaySession(session);
  }, session.idleMs);
  session.timer.unref?.();
}

class SiteFundedCodexProxy {
  private readonly sessions = new Map<string, Session>();
  private readonly relaySessions = new Map<string, RelaySession>();
  private server?: ReturnType<typeof createServer>;
  private listening?: Promise<number>;
  // Tests listen on an ephemeral port instead of the host's fixed range.
  ports?: number[];

  private ensureListening(): Promise<number> {
    // Concurrent turns share one listen attempt; a failed attempt is retried
    // by the next turn.
    this.listening ??= this.listen().catch((err) => {
      this.listening = undefined;
      throw err;
    });
    return this.listening;
  }

  private async listen(): Promise<number> {
    if (!this.server) {
      this.server = createServer((request, response) => {
        void this.handle(request, response).catch((err) => {
          logger.warn("site-funded Codex proxy request failed", {
            err: `${err}`,
          });
          if (!response.headersSent) {
            jsonResponse(response, 502, `OpenAI request failed: ${err}`);
          } else if (!response.writableEnded) {
            response.destroy(err instanceof Error ? err : undefined);
          }
        });
      });
    }
    const server = this.server;
    const ports = this.ports ?? siteFundedCodexProxyPorts();
    let lastError: unknown;
    for (const port of ports) {
      try {
        await new Promise<void>((resolve, reject) => {
          const onError = (err: Error) => {
            server.off("listening", onListening);
            reject(err);
          };
          const onListening = () => {
            server.off("error", onError);
            resolve();
          };
          server.once("error", onError);
          server.once("listening", onListening);
          // pasta delivers project connections to host.containers.internal
          // on the host's loopback.
          server.listen(port, "127.0.0.1");
        });
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== "EADDRINUSE") throw err;
        lastError = err;
        continue;
      }
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("failed to determine site-funded Codex proxy port");
      }
      server.unref();
      logger.info("site-funded Codex provider proxy listening", {
        port: address.port,
      });
      return address.port;
    }
    throw new Error(
      `no free site-funded Codex proxy port in ${ports[0]}-${ports[ports.length - 1]}: ${lastError}`,
    );
  }

  async startSession({
    reservation,
    apiKey,
    onUsage,
    extend,
    upstreamBaseUrl = DEFAULT_UPSTREAM_BASE_URL,
  }: {
    reservation: SiteFundedCodexReservation;
    apiKey: string;
    onUsage: (event: SiteFundedCodexUsageEvent) => Promise<void>;
    extend?: SiteFundedExtend;
    upstreamBaseUrl?: string;
  }): Promise<SiteFundedProxySession> {
    const port = await this.ensureListening();
    const token = randomBytes(32).toString("base64url");
    const makeActiveTurn = ({
      reservation,
      onUsage,
      extend,
    }: {
      reservation: SiteFundedCodexReservation;
      onUsage: (event: SiteFundedCodexUsageEvent) => Promise<void>;
      extend?: SiteFundedExtend;
    }): ActiveTurn => ({
      reservation,
      policy: reservation.policy,
      startedAt: Date.now(),
      requestSequence: 0,
      costMicrousd: 0,
      reservedMicrousd: reservation.reservedMicrousd,
      extend,
      extensionSequence: 0,
      requestQueueTail: Promise.resolve(),
      requestQueueDepth: 0,
      closed: false,
      onUsage,
    });
    const session: Session = {
      token,
      apiKey,
      upstreamBaseUrl: upstreamBaseUrl.replace(/\/$/, ""),
      closed: false,
      activeTurn: makeActiveTurn({ reservation, onUsage, extend }),
    };
    this.sessions.set(token, session);
    return {
      reservationId: reservation.reservationId,
      baseUrl: `http://host.containers.internal:${port}/v1`,
      token,
      policy: reservation.policy,
      activate: (opts) => {
        if (session.closed) {
          throw new Error("site-funded Codex proxy runtime is closed");
        }
        if (session.activeTurn && !session.activeTurn.closed) {
          throw new Error("site-funded Codex proxy already has an active turn");
        }
        session.activeTurn = makeActiveTurn(opts);
        session.endedMessage = undefined;
      },
      deactivate: (reservationId, reason) => {
        const turn = session.activeTurn;
        if (!turn || turn.reservation.reservationId !== reservationId) return;
        turn.closed = true;
        session.activeTurn = undefined;
        turn.endedMessage = reason
          ? siteFundedTurnEndedMessage({
              reason,
              maxTurnDurationMs: turn.policy.maxTurnDurationMs,
            })
          : undefined;
        session.endedMessage = turn.endedMessage;
      },
      close: () => {
        session.closed = true;
        if (session.activeTurn) session.activeTurn.closed = true;
        session.activeTurn = undefined;
        this.sessions.delete(token);
      },
    };
  }

  async startRelaySession({
    upstream,
    allowedPathPrefix,
    allowedPaths,
    allowedMethods,
    credentialHeader,
    credentialValue,
    credentialId,
    tokenPrefix = "",
    allowHttpForTests,
    idleMs = RELAY_IDLE_MS,
  }: {
    upstream: string;
    allowedPathPrefix: string;
    /** The only paths allowed, exactly, each within allowedPathPrefix. */
    allowedPaths?: readonly string[];
    allowedMethods?: readonly string[];
    credentialHeader: string;
    credentialValue: () => Promise<string> | string;
    /** Names the credential in the log when it cannot be used. */
    credentialId?: string;
    /** Prepended to the random token, e.g. so it looks like the provider's. */
    tokenPrefix?: string;
    allowHttpForTests?: boolean;
    idleMs?: number;
  }): Promise<ProviderRelaySession> {
    if (!(idleMs > 0)) throw Error("Invalid relay session idle time");
    const checked = validateProviderRelayPolicy({
      upstream,
      allowedPathPrefix,
      credentialHeader,
      allowedMethods,
      allowHttpForTests,
    });
    if (!/^[A-Za-z0-9_-]*$/.test(tokenPrefix))
      throw Error("Invalid relay token prefix");
    if (
      allowedPaths?.some(
        (path) =>
          !/^\/[A-Za-z0-9_/-]+$/.test(path) ||
          path.includes("//") ||
          !path.startsWith(allowedPathPrefix),
      )
    )
      throw Error("Invalid relay paths");
    const port = await this.ensureListening();
    const token = `${tokenPrefix}${randomBytes(32).toString("base64url")}`;
    const session: RelaySession = {
      policy: {
        ...checked,
        allowedPathPrefix,
        allowedPaths: allowedPaths ? new Set(allowedPaths) : undefined,
        credentialHeader,
        credentialValue,
      },
      credentialId,
      requests: new Set(),
      closed: false,
      suspended: false,
      inTurn: false,
      idleMs,
      deadline: 0,
      generation: 0,
    };
    // until the first turn, as after every turn
    armRelayDeadline(session);
    this.relaySessions.set(token, session);
    return {
      baseUrl: `http://host.containers.internal:${port}`,
      token,
      beginTurn: () => {
        if (session.closed) return;
        if (session.timer) clearTimeout(session.timer);
        session.generation++;
        session.suspended = false;
        session.inTurn = true;
      },
      endTurn: () => {
        // only a turn's end starts the deadline: never a later call again
        if (session.closed || !session.inTurn) return;
        session.inTurn = false;
        armRelayDeadline(session);
      },
      close: () => {
        session.closed = true;
        if (session.timer) clearTimeout(session.timer);
        this.relaySessions.delete(token);
        suspendRelaySession(session);
      },
    };
  }

  async shutdown(): Promise<void> {
    this.sessions.clear();
    for (const session of this.relaySessions.values()) {
      session.closed = true;
      if (session.timer) clearTimeout(session.timer);
      suspendRelaySession(session);
    }
    this.relaySessions.clear();
    const server = this.server;
    this.server = undefined;
    this.listening = undefined;
    if (!server?.listening) return;
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }

  // A relay session's token: the session, "suspended" while it may not be
  // used, or undefined when the bearer is no relay token.
  private relaySessionFor(
    request: IncomingMessage,
  ): RelaySession | "suspended" | undefined {
    const match = /^Bearer\s+(.+)$/i.exec(
      `${request.headers.authorization ?? ""}`,
    );
    const session = match ? this.relaySessions.get(match[1]) : undefined;
    if (!session || session.closed) return undefined;
    // the deadline holds even if its timer has not run yet
    if (!session.suspended && !session.inTurn && Date.now() >= session.deadline)
      suspendRelaySession(session);
    if (session.suspended) return "suspended";
    return session;
  }

  private sessionFor(request: IncomingMessage): Session | undefined {
    const authorization = `${request.headers.authorization ?? ""}`;
    const match = /^Bearer\s+(.+)$/i.exec(authorization);
    return match ? this.sessions.get(match[1]) : undefined;
  }

  private async recordUsage({
    turn,
    requestSequence,
    payload,
    providerRequestId,
    durationMs,
  }: {
    turn: ActiveTurn;
    requestSequence: number;
    payload: any;
    providerRequestId?: string;
    durationMs: number;
  }): Promise<boolean> {
    const usage = usageFromProviderPayload(payload);
    if (!usage) return false;
    const event: SiteFundedCodexUsageEvent = {
      eventId: siteFundedUsageEventId(
        turn.reservation.reservationId,
        requestSequence,
      ),
      reservationId: turn.reservation.reservationId,
      providerRequestId: usage.providerRequestId ?? providerRequestId,
      requestSequence,
      model: turn.policy.model,
      inputTokens: usage.inputTokens,
      cachedInputTokens: usage.cachedInputTokens,
      cacheWriteInputTokens: usage.cacheWriteInputTokens,
      outputTokens: usage.outputTokens,
      reasoningOutputTokens: usage.reasoningOutputTokens,
      durationMs,
    };
    const cost = computeSiteFundedCodexRequestCost({
      model: event.model,
      usage: event,
    });
    turn.costMicrousd += cost.costMicrousd;
    // A rolling turn is checked as each request starts (it may be extended).
    if (
      !turn.reservation.rolling &&
      turn.costMicrousd >= turn.policy.maxTurnCostMicrousd
    ) {
      turn.blockedReason =
        "This included Codex turn reached its emergency cost limit. Start a new turn, or connect a ChatGPT plan or personal OpenAI API key.";
    }
    try {
      await turn.onUsage(event);
    } catch (err) {
      turn.blockedReason =
        "CoCalc could not save this included Codex turn's usage, so it paused the turn. Start a new turn in a minute, or connect your own ChatGPT plan or OpenAI API key.";
      logger.error("failed to persist site-funded Codex provider usage", {
        reservationId: turn.reservation.reservationId,
        requestSequence,
        err: `${err}`,
      });
    }
    return true;
  }

  private blockCompletedResponseWithoutUsage({
    turn,
    requestSequence,
    providerRequestId,
    contentType,
  }: {
    turn: ActiveTurn;
    requestSequence: number;
    providerRequestId?: string;
    contentType: string;
  }): void {
    turn.blockedReason =
      "OpenAI completed a response without usage data, so CoCalc paused this included turn to prevent unmetered spending.";
    logger.error("completed site-funded Codex response omitted usage", {
      reservationId: turn.reservation.reservationId,
      requestSequence,
      providerRequestId,
      contentType,
    });
  }

  private async handle(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const relay = this.relaySessionFor(request);
    if (relay === "suspended") {
      request.resume();
      jsonResponse(response, 401, "Relay session is suspended");
      return;
    }
    if (relay) {
      // no request moves the between-turn deadline (armRelayDeadline)
      try {
        await forwardProviderRequest({
          request,
          response,
          policy: relay.policy,
          requests: relay.requests,
          // suspended while the credential was looked up counts as closed
          isClosed: () => relay.closed || relay.suspended,
        });
      } catch (err) {
        // Nothing was sent. The caller sees fixed text only; an error may hold
        // internal details, so only its kind is logged.
        request.resume();
        const { status, message, reason } = relayRefusal(err);
        if (reason !== "relay-closed")
          logger.warn("refused a provider request: no usable credential", {
            reason,
            credentialId: relay.credentialId,
          });
        jsonResponse(response, status, message);
      }
      return;
    }
    const session = this.sessionFor(request);
    if (!session || session.closed) {
      jsonResponse(response, 401, "invalid or expired funded proxy credential");
      return;
    }
    const turn = session.activeTurn;
    if (!turn || turn.closed) {
      jsonResponse(
        response,
        403,
        session.endedMessage ?? "site-funded Codex turn is not active",
      );
      return;
    }
    const requestUrl = new URL(request.url ?? "/", "http://localhost");
    if (request.method !== "POST" || requestUrl.pathname !== "/v1/responses") {
      jsonResponse(response, 404, "only POST /v1/responses is supported");
      return;
    }
    if (turn.requestQueueDepth >= MAX_PROVIDER_REQUEST_QUEUE_DEPTH) {
      jsonResponse(
        response,
        429,
        "too many overlapping provider requests for this funded turn",
      );
      return;
    }

    const startedAt = Date.now();
    let releaseRequest!: () => void;
    const previousRequest = turn.requestQueueTail;
    const currentRequest = new Promise<void>((resolve) => {
      releaseRequest = resolve;
    });
    turn.requestQueueTail = previousRequest.then(() => currentRequest);
    turn.requestQueueDepth += 1;
    const queueDepth = turn.requestQueueDepth;
    const queuedAt = Date.now();
    await previousRequest;
    const queueWaitMs = Date.now() - queuedAt;
    if (queueDepth > 1) {
      logger.info("serialized overlapping site-funded Codex request", {
        reservationId: turn.reservation.reservationId,
        queueDepth,
        queueWaitMs,
      });
    }
    try {
      let requestedBody: any;
      try {
        const bodyBuffer = await readBody(
          request,
          siteFundedCodexMaxRequestBodyBytes(turn.policy),
        );
        requestedBody = JSON.parse(bodyBuffer.toString("utf8"));
      } catch (err: any) {
        jsonResponse(
          response,
          err?.statusCode ?? 400,
          `${err?.message ?? err}`,
        );
        return;
      }
      let body: any;
      try {
        // Requests of a turn run one at a time (this queue), so what the
        // turn holds is checked, and extended, with the previous request's
        // usage counted.
        await fundRequest(turn);
        // Recheck turn limits after waiting because the preceding request may
        // have closed or exhausted this turn while persisting its usage.
        body = boundedProviderRequest({ body: requestedBody, turn });
      } catch (err: any) {
        jsonResponse(
          response,
          err?.statusCode ?? 400,
          `${err?.message ?? err}`,
        );
        return;
      }
      turn.requestSequence += 1;
      const requestSequence = turn.requestSequence;
      // Do not forward project-controlled OpenAI organization, project, or
      // feature headers with the site's credential.
      const headers = new Headers({
        authorization: `Bearer ${session.apiKey}`,
        "content-type": "application/json",
      });
      let upstream: Response;
      try {
        upstream = await fetch(`${session.upstreamBaseUrl}/responses`, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
        });
      } catch (err) {
        jsonResponse(response, 502, `OpenAI request failed: ${err}`);
        return;
      }
      const responseHeaders: Record<string, string> = {};
      upstream.headers.forEach((value, name) => {
        if (
          !["content-encoding", "content-length", "transfer-encoding"].includes(
            name,
          )
        ) {
          responseHeaders[name] = value;
        }
      });
      response.writeHead(upstream.status, responseHeaders);
      const providerRequestId =
        upstream.headers.get("x-request-id") ?? undefined;
      const contentType = upstream.headers.get("content-type") ?? "";
      if (!upstream.body) {
        response.end();
        if (upstream.ok) {
          this.blockCompletedResponseWithoutUsage({
            turn,
            requestSequence,
            providerRequestId,
            contentType,
          });
        }
        return;
      }

      if (!contentType.includes("text/event-stream")) {
        const text = await upstream.text();
        response.end(text);
        if (!upstream.ok) {
          logger.warn("OpenAI rejected site-funded Codex request", {
            reservationId: turn.reservation.reservationId,
            requestSequence,
            providerRequestId,
            status: upstream.status,
          });
          return;
        }
        try {
          const payload = JSON.parse(text);
          const recorded = await this.recordUsage({
            turn,
            requestSequence,
            payload,
            providerRequestId,
            durationMs: Date.now() - startedAt,
          });
          const status = providerResponseStatus(payload);
          if (!recorded && status !== "failed" && status !== "incomplete") {
            this.blockCompletedResponseWithoutUsage({
              turn,
              requestSequence,
              providerRequestId,
              contentType,
            });
          }
        } catch (err) {
          turn.blockedReason = `Invalid OpenAI usage response: ${err}`;
        }
        return;
      }

      const decoder = new TextDecoder();
      let pending = "";
      let usageRecorded = false;
      let terminalStatus: ProviderResponseStatus | null = null;
      const processEventLine = async (line: string): Promise<void> => {
        if (!line.startsWith("data:")) return;
        const data = line.slice(5).trim();
        if (!data || data === "[DONE]") return;
        try {
          const payload = JSON.parse(data);
          const status = providerResponseStatus(payload);
          if (status) terminalStatus = status;
          if (!usageRecorded && status) {
            usageRecorded = await this.recordUsage({
              turn,
              requestSequence,
              payload,
              providerRequestId,
              durationMs: Date.now() - startedAt,
            });
          }
        } catch {
          // Ignore non-JSON SSE comments and partial diagnostic events.
        }
      };
      try {
        for await (const chunk of upstream.body as any) {
          const buffer = Buffer.from(chunk);
          response.write(buffer);
          pending += decoder.decode(buffer, { stream: true });
          const lines = pending.split("\n");
          pending = lines.pop() ?? "";
          for (const line of lines) {
            await processEventLine(line);
          }
        }
        pending += decoder.decode();
        for (const line of pending.split("\n")) {
          await processEventLine(line);
        }
      } finally {
        response.end();
      }
      if (!upstream.ok) {
        logger.warn("OpenAI rejected streaming site-funded Codex request", {
          reservationId: turn.reservation.reservationId,
          requestSequence,
          providerRequestId,
          status: upstream.status,
        });
      } else if (
        !usageRecorded &&
        terminalStatus !== "failed" &&
        terminalStatus !== "incomplete"
      ) {
        this.blockCompletedResponseWithoutUsage({
          turn,
          requestSequence,
          providerRequestId,
          contentType,
        });
      }
    } finally {
      turn.requestQueueDepth -= 1;
      releaseRequest();
    }
  }
}

const proxy = new SiteFundedCodexProxy();

export async function startSiteFundedCodexProxySession(
  opts: Parameters<SiteFundedCodexProxy["startSession"]>[0],
): Promise<SiteFundedProxySession> {
  return await proxy.startSession(opts);
}

/** A credential relay session on the project-reachable provider proxy. */
export async function startProviderRelaySession(
  opts: Parameters<SiteFundedCodexProxy["startRelaySession"]>[0],
): Promise<ProviderRelaySession> {
  return await proxy.startRelaySession(opts);
}

export async function shutdownSiteFundedCodexProxyForTests(): Promise<void> {
  await proxy.shutdown();
}

// undefined restores the host's fixed range.
export function setSiteFundedCodexProxyPortsForTests(ports?: number[]): void {
  proxy.ports = ports;
}
