import { readFile } from "node:fs/promises";
import { connect } from "@cocalc/conat/core/client";
import { withTimeout } from "./context";
import { agentRpcErrorCause } from "./agent-rpc-cause";
import { selectProjectApiRelayTransport } from "../../core/api-relay";
import type {
  AgentNetworkDiscovery,
  AgentNetworkProposal,
} from "@cocalc/conat/agents/personal";
import {
  AGENT_RPC_ADMISSION_CAPACITY_CODE,
  agentRpcAdmissionCapacityError,
  isAgentRpcAdmissionCapacityError,
  isAgentRpcAdmissionCapacityResponse,
  rpcOutcome,
  validateAgentRpcRequest,
  validateAgentRpcOutcome,
  validateAgentRpcBroadcastOutcome,
  validateAgentRpcPreparation,
  type AgentRpcRequest,
  type AgentRpcOutcome,
  type AgentRpcPreparation,
  type AgentRpcBroadcastOutcome,
} from "@cocalc/conat/agents/rpc";
import {
  AGENT_IDENTITY_FILE_ENV,
  AGENT_IDENTITY_TOKEN_PREFIX,
  agentMessagingSubject,
  agentInboxPrefix,
  requireUuid,
  validateAgentInspection,
  type AgentInspectionRequest,
  type AgentInspectionResult,
  type AgentCredential,
} from "@cocalc/conat/agents/protocol";

export function validateIdentityCredential(value: AgentCredential): void {
  if (
    !value ||
    typeof value.token !== "string" ||
    !value.token.startsWith(AGENT_IDENTITY_TOKEN_PREFIX)
  )
    throw new Error("invalid agent identity credential");
  requireUuid(value.agent_id, "agent_id");
  requireUuid(value.run_id, "run_id");
  if (!Number.isFinite(value.expires_at) || value.expires_at <= Date.now())
    throw new Error(
      "agent identity credential has expired; no account/project fallback is permitted",
    );
}

export async function readIdentityCredential(): Promise<AgentCredential> {
  const file = process.env[AGENT_IDENTITY_FILE_ENV];
  if (!file)
    throw new Error(
      "a runtime-issued COCALC_AGENT_IDENTITY_FILE is required; this operation never uses account/project credentials",
    );
  let credential: AgentCredential;
  try {
    credential = JSON.parse(await readFile(file, "utf8"));
  } catch {
    throw new Error(
      "unable to read agent identity credential; no account/project fallback is permitted",
    );
  }
  validateIdentityCredential(credential);
  return credential;
}

export function sendIdentityMessage(
  request: AgentInspectionRequest,
  apiUrl?: string,
): Promise<AgentInspectionResult>;
export function sendIdentityMessage(
  request: Extract<AgentRpcRequest, { action: "destinations" }>,
  apiUrl?: string,
): Promise<AgentNetworkDiscovery>;
export function sendIdentityMessage(
  request: Extract<AgentRpcRequest, { action: "propose-network" }>,
  apiUrl?: string,
): Promise<AgentNetworkProposal>;
export function sendIdentityMessage(
  request: Extract<AgentRpcRequest, { action: "broadcast" }>,
  apiUrl?: string,
): Promise<AgentRpcBroadcastOutcome>;
export function sendIdentityMessage(
  request: Extract<
    AgentRpcRequest,
    { action: "send" | "inspect" | "withdraw" }
  >,
  apiUrl?: string,
): Promise<AgentRpcOutcome>;
export function sendIdentityMessage(
  request: Extract<
    AgentRpcRequest,
    { action: "prepare-attachments" | "cancel-attachments" }
  >,
  apiUrl?: string,
): Promise<AgentRpcPreparation>;
export function sendIdentityMessage(
  request: AgentRpcRequest,
  apiUrl?: string,
): Promise<AgentNetworkDiscovery | AgentRpcPreparation>;
export async function sendIdentityMessage(
  request: AgentInspectionRequest | AgentRpcRequest,
  apiUrl?: string,
): Promise<
  | AgentInspectionResult
  | AgentNetworkDiscovery
  | AgentNetworkProposal
  | AgentRpcBroadcastOutcome
  | AgentRpcOutcome
  | AgentRpcPreparation
> {
  if ("version" in request) validateAgentRpcRequest(request);
  else validateAgentInspection(request);
  const credential = await readIdentityCredential();
  // Current runtime issuance omits api_url. Bind those credentials to the
  // runtime's configured API, never to a caller-supplied --api or relay route.
  const credentialSite = credential.api_url ?? process.env.COCALC_API_URL;
  if (!credentialSite?.trim())
    throw new Error(
      "agent identity requires an issuing api_url or runtime COCALC_API_URL; --api cannot establish credential scope",
    );
  const address = apiUrl || credentialSite;
  const relay = await selectProjectApiRelayTransport({
    apiBaseUrl: address,
    credentialSite,
  });
  const client = connect({
    address: relay?.address ?? address,
    extraHeaders: relay?.extraHeaders,
    noCache: true,
    rejectUnauthorized: true,
    auth: { bearer: credential.token },
    inboxPrefix: agentInboxPrefix(credential.agent_id, credential.run_id),
  });
  try {
    const pending = client.request(
      agentMessagingSubject(credential.agent_id, credential.run_id),
      request,
      {
        timeout: "version" in request ? 50_000 : 30_000,
        waitForInterest: false,
      },
    );
    // Transport timeouts may not include DNS, connection, or sign-in waits.
    // Closing the client in finally prevents a late connection from sending.
    const response =
      "version" in request
        ? await withTimeout(pending, 50_000, "agent RPC deadline exceeded")
        : await pending;
    if (isAgentRpcAdmissionCapacityResponse(response.data))
      throw agentRpcAdmissionCapacityError();
    if (response.data?.error) throw new Error(response.data.error);
    if (!response.data?.result)
      throw new Error("message receipt was not confirmed");
    if ("version" in request && request.action === "prepare-attachments")
      validateAgentRpcPreparation(response.data.result, request);
    if ("version" in request && request.action === "broadcast")
      validateAgentRpcBroadcastOutcome(response.data.result, request);
    if (
      "version" in request &&
      (request.action === "send" ||
        request.action === "inspect" ||
        request.action === "withdraw" ||
        request.action === "cancel-attachments")
    )
      validateAgentRpcOutcome(response.data.result, request);
    return response.data.result;
  } catch (error) {
    // The hub refused before reading the request: a definite, retryable
    // rejection rather than an unknown outcome.
    if (
      isAgentRpcAdmissionCapacityError(error) &&
      "version" in request &&
      (request.action === "send" || request.action === "prepare-attachments")
    )
      return rpcOutcome(request, "rejected", {
        code: AGENT_RPC_ADMISSION_CAPACITY_CODE,
        chat_effect: "none",
        reason: (error as Error).message,
      });
    if ("version" in request && request.action === "prepare-attachments")
      return rpcOutcome(request, "rejected", {
        code: "attachment_preparation_unavailable",
        chat_effect: "none",
        reason:
          "Attachment preparation was not acknowledged; no file payload or message was sent. Project startup may still finish.",
      });
    if ("version" in request && request.action === "withdraw")
      return rpcOutcome(request, "unknown", {
        reason: `No authoritative response (${agentRpcErrorCause(error)}); inspect to see whether it was withdrawn`,
      });
    if (
      "version" in request &&
      (request.action === "send" || request.action === "inspect")
    )
      return rpcOutcome(request, "unknown", {
        reason: `No authoritative response (${agentRpcErrorCause(error)}); inspection is safe, explicit retry may duplicate work`,
      });
    throw error;
  } finally {
    client.close();
  }
}
