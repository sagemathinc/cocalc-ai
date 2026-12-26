/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

import getLogger from "@cocalc/backend/logger";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type {
  ClientRequest,
  IncomingHttpHeaders,
  IncomingMessage,
  ServerResponse,
} from "node:http";

const logger = getLogger("project-host:acp:credential-http-relay");

// A provider that takes longer than this to begin its answer is worth a line.
const SLOW_ANSWER_MS = 30_000;

const MAX_REQUEST_BYTES = 128 * 1024 * 1024;
// The header of the former per-sidecar socket relay: never forwarded.
const RELAY_HEADER = "x-cocalc-credential-relay";
const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

function safeHeaders(
  source: IncomingHttpHeaders,
  credentialHeader: string,
): IncomingHttpHeaders {
  const target: IncomingHttpHeaders = {};
  const blocked = new Set([
    ...HOP_BY_HOP_HEADERS,
    "host",
    RELAY_HEADER,
    "authorization",
    "x-api-key",
    credentialHeader.toLowerCase(),
  ]);
  for (const [name, value] of Object.entries(source)) {
    if (!blocked.has(name.toLowerCase()) && value !== undefined) {
      target[name] = value;
    }
  }
  return target;
}

function fail(response: ServerResponse, status: number, message: string): void {
  if (response.headersSent) {
    response.destroy();
    return;
  }
  response.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
  });
  response.end(JSON.stringify({ error: message }));
}

function forwardResponse(upstream: IncomingMessage, response: ServerResponse) {
  const headers = safeHeaders(upstream.headers, "");
  response.writeHead(upstream.statusCode ?? 502, headers);
  upstream.pipe(response);
}

/**
 * The hub answered, and the credential is not usable: revoked, removed, or no
 * longer this account's. Any other failure to resolve a credential (a timeout,
 * a lost hub connection) says nothing about the credential itself.
 */
export class CredentialRevokedError extends Error {
  constructor(message = "Credential is unavailable or revoked") {
    super(message);
    this.name = "CredentialRevokedError";
  }
}

/**
 * The hub answered that this project, or its owner in it, may not use the
 * credential here: its owner left the project, or the project was deleted or is
 * on another host now. The credential itself may be fine, so reconnecting it
 * would not help.
 */
export class CredentialAccessError extends Error {
  constructor() {
    super("This project may not use the credential");
    this.name = "CredentialAccessError";
  }
}

/**
 * hosts.getExternalCredential throws its refusal, like any failure, so it is
 * known only by its fixed text (Codex: HUB_REASON_PATTERNS). callHub appends
 * its own context. Any other error is returned as it is.
 */
export function credentialLookupError(err: unknown): unknown {
  const message = `${(err as any)?.message ?? ""}`.replace(/^(Error:\s*)+/, "");
  return /^host is not authorized for this credential project\b/.test(message)
    ? new CredentialAccessError()
    : err;
}

/** The relay session ended while a request waited for its credential. */
export class RelayClosedError extends Error {
  constructor() {
    super("Relay is closed");
    this.name = "RelayClosedError";
  }
}

export interface ProviderRelayPolicy {
  /** A fixed HTTPS origin (see validateProviderRelayPolicy). */
  upstream: URL;
  allowedPathPrefix: string;
  /**
   * When set, the only paths allowed, matched exactly on the raw
   * request-target (a query may follow), not on the parsed URL.
   */
  allowedPaths?: ReadonlySet<string>;
  allowedMethods: ReadonlySet<string>;
  credentialHeader: string;
  /**
   * The credential header's value, revalidated for each request. Throws
   * CredentialRevokedError when the credential is known to be gone, and
   * CredentialAccessError when the hub refuses it to this project.
   */
  credentialValue: () => Promise<string> | string;
}

/** Checked once when a relay session is created. */
export function validateProviderRelayPolicy(options: {
  upstream: string;
  allowedPathPrefix: string;
  credentialHeader: string;
  allowedMethods?: readonly string[];
  allowHttpForTests?: boolean;
}): { upstream: URL; allowedMethods: Set<string> } {
  const upstream = new URL(options.upstream);
  if (
    upstream.username ||
    upstream.password ||
    upstream.search ||
    upstream.hash ||
    (upstream.protocol !== "https:" &&
      !(options.allowHttpForTests && upstream.protocol === "http:"))
  ) {
    throw Error("Credential relay upstream must be a fixed HTTPS origin");
  }
  if (
    !options.allowedPathPrefix.startsWith("/") ||
    options.allowedPathPrefix.includes("..") ||
    !/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(options.credentialHeader)
  ) {
    throw Error("Invalid credential relay policy");
  }
  const allowedMethods = new Set(
    (options.allowedMethods ?? ["GET", "POST"]).map((method) =>
      method.toUpperCase(),
    ),
  );
  if (
    allowedMethods.size === 0 ||
    [...allowedMethods].some((method) => !/^[A-Z]+$/.test(method))
  ) {
    throw Error("Invalid credential relay methods");
  }
  return { upstream, allowedMethods };
}

/**
 * Forward one already-authorized request to the provider with the
 * credential header set, never forwarding the caller's own credentials or
 * hop-by-hop headers. Used by the relay sessions on the project-reachable
 * provider proxy (site-funded-proxy.ts). Throws, with nothing sent, when the
 * credential cannot be resolved or the relay closed meanwhile.
 */
export async function forwardProviderRequest({
  request,
  response,
  policy,
  requests,
  isClosed,
}: {
  request: IncomingMessage;
  response: ServerResponse;
  policy: ProviderRelayPolicy;
  /** In-flight provider requests, destroyed when the relay closes. */
  requests: Set<ClientRequest>;
  isClosed: () => boolean;
}): Promise<void> {
  if (
    !request.method ||
    !policy.allowedMethods.has(request.method.toUpperCase())
  ) {
    request.resume();
    fail(response, 405, "Provider request method is outside relay policy");
    return;
  }
  // The policy is checked on what the caller sent, before any parsing: only
  // origin-form ("/path?query"; never "http://host/..." or "//host/...", which
  // name another host), and no encoded or backslash separators or dots,
  // which URL parsing folds or leaves for the provider to decode
  // differently (S1).
  const raw = request.url ?? "";
  const rawPath = raw.split("?")[0];
  if (
    !raw.startsWith("/") ||
    raw.startsWith("//") ||
    /%2f|%5c|%2e|\\/i.test(raw) ||
    (policy.allowedPaths != null && !policy.allowedPaths.has(rawPath))
  ) {
    request.resume();
    fail(response, 403, "Provider request is outside relay policy");
    return;
  }
  let target: URL;
  try {
    target = new URL(raw, policy.upstream);
  } catch {
    request.resume();
    fail(response, 400, "Invalid provider request");
    return;
  }
  if (
    target.origin !== policy.upstream.origin ||
    !target.pathname.startsWith(policy.allowedPathPrefix)
  ) {
    request.resume();
    fail(response, 403, "Provider request is outside relay policy");
    return;
  }
  const headers = safeHeaders(request.headers, policy.credentialHeader);
  headers.host = policy.upstream.host;
  const value = await policy.credentialValue();
  // The stored value cannot be sent, and no retry changes it.
  if (!value || /[\r\n]/.test(value))
    throw new CredentialRevokedError("Invalid relay credential");
  headers[policy.credentialHeader] = value;
  if (isClosed() || request.destroyed) throw new RelayClosedError();
  const send =
    policy.upstream.protocol === "https:" ? httpsRequest : httpRequest;
  let sent = 0;
  const startedAt = Date.now();
  let answeredAfterMs: number | undefined;
  let answerStatus: number | undefined;
  let logged = false;
  // One line for a request that failed or was slow: only times and status.
  const logRequest = (outcome: string, status?: number) => {
    if (logged) return;
    logged = true;
    logger.warn("provider request was slow or failed", {
      outcome,
      status,
      answered_after_ms: answeredAfterMs,
      elapsed_ms: Date.now() - startedAt,
    });
  };
  let timedOut = false;
  let providerRequest: ClientRequest;
  try {
    providerRequest = send(
      target,
      { method: request.method, headers },
      (providerResponse) => {
        answeredAfterMs = Date.now() - startedAt;
        const status = providerResponse.statusCode ?? 502;
        answerStatus = status;
        if (status === 429 || status >= 500) logRequest("error-status", status);
        providerResponse.once("close", () => {
          if (!providerResponse.complete) {
            // The answer was cut off. pipe() doesn't end the caller's response
            // then: without this the caller waits for the rest.
            if (!response.destroyed && !isClosed())
              logRequest(timedOut ? "timeout" : "broken-off", status);
            response.destroy();
          }
          // Only at the end: a slow answer that is cut off is named as that.
          if ((answeredAfterMs ?? 0) >= SLOW_ANSWER_MS)
            logRequest("slow", status);
        });
        forwardResponse(providerResponse, response);
      },
    );
  } catch {
    request.resume();
    fail(response, 502, "Provider request could not be started");
    return;
  }
  providerRequest.setTimeout(10 * 60_000, () => {
    timedOut = true;
    providerRequest.destroy(Error("provider timeout"));
  });
  requests.add(providerRequest);
  providerRequest.once("close", () => requests.delete(providerRequest));
  request.on("data", (chunk: Buffer) => {
    sent += chunk.length;
    if (sent > MAX_REQUEST_BYTES) {
      providerRequest.destroy(Error("request too large"));
      request.destroy();
    }
  });
  request.on("error", () => providerRequest.destroy());
  providerRequest.on("error", () => {
    // Not when the caller went away or the relay closed: no provider failure.
    // (request.destroyed is also true once the whole request was read.)
    if (!response.destroyed && !isClosed() && sent <= MAX_REQUEST_BYTES)
      logRequest(
        timedOut
          ? "timeout"
          : answerStatus === undefined
            ? "no-answer"
            : "broken-off",
        answerStatus,
      );
    fail(
      response,
      sent > MAX_REQUEST_BYTES ? 413 : 502,
      "Provider unavailable",
    );
  });
  request.pipe(providerRequest);
}
