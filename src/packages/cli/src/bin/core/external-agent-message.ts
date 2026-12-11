import { connect } from "@cocalc/conat/core/client";
import { agentRpcErrorCause } from "./agent-rpc-cause";
import { selectProjectApiRelayTransport } from "../../core/api-relay";
import {
  externalAgentInbox,
  externalAgentSubject,
  type ExternalAgentInboxMessage,
} from "@cocalc/conat/agents/external";
import {
  AGENT_RPC_ADMISSION_CAPACITY_CODE,
  agentRpcAdmissionCapacityError,
  isAgentRpcAdmissionCapacityError,
  isAgentRpcAdmissionCapacityResponse,
  validateAgentRpcRequest,
  validateAgentRpcOutcome,
  validateAgentRpcPreparation,
  validateAgentRpcBroadcastOutcome,
  rpcOutcome,
  type AgentRpcRequest,
  type AgentRpcOutcome,
  type AgentRpcPreparation,
  type AgentRpcBroadcastOutcome,
} from "@cocalc/conat/agents/rpc";
import type {
  AgentNetworkDiscovery,
  AgentNetworkProposal,
} from "@cocalc/conat/agents/personal";
import {
  matchesAgentNetwork,
  resolveAgentName,
  type ResolvedAgentDestination,
} from "./agent-destination";
import { readExternalAgentCredential } from "./external-agent-profile";
import { withTimeout } from "./context";

function waitForExternalSignIn(
  client: ReturnType<typeof connect>,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const finish = (error?: Error) => {
      clearTimeout(timer);
      client.off("info", check);
      client.off("connected", check);
      client.off("closed", closed);
      client.conn.off("connect_error", failed);
      if (error) reject(error);
      else resolve();
    };
    const check = () => {
      if (client.info?.user?.error) failed();
      else if (client.isConnected() && client.isSignedIn()) finish();
    };
    // Do not relay raw connection errors, which may contain credential details.
    const failed = () =>
      finish(
        new Error("External agent sign-in failed; no submission attempted"),
      );
    const closed = () =>
      finish(new Error("External agent connection closed before sign-in"));
    const timer = setTimeout(
      () => finish(new Error("External agent sign-in deadline exceeded")),
      10_000,
    );
    client.on("info", check);
    client.on("connected", check);
    client.on("closed", closed);
    client.conn.on("connect_error", failed);
    check();
  });
}

/** An explicit profile pins both identity and site; ambient human auth/API is ignored. */
export async function sendExternalAgentMessage(
  profile: string,
  request: AgentRpcRequest,
): Promise<
  | AgentNetworkDiscovery
  | AgentNetworkProposal
  | AgentRpcBroadcastOutcome
  | AgentRpcOutcome
  | AgentRpcPreparation
  | ExternalAgentInboxMessage[]
  | { acknowledged: true; message_id: string }
> {
  validateAgentRpcRequest(request);
  if ("file_references" in request && request.file_references !== undefined)
    throw new Error(
      "External agents may send snapshots, not guidance or project references",
    );
  const credential = readExternalAgentCredential(profile);
  const { account_id, installation_id } = credential.source;
  const relay = await selectProjectApiRelayTransport({
    apiBaseUrl: credential.api_url,
    credentialSite: credential.api_url,
  });
  const client = connect({
    address: relay?.address ?? credential.api_url,
    extraHeaders: relay?.extraHeaders,
    noCache: true,
    reconnection: false,
    rejectUnauthorized: true,
    auth: { bearer: credential.token },
    inboxPrefix: externalAgentInbox(account_id, installation_id),
  });
  let submissionStarted = false;
  try {
    // Authenticate before creating a publish. A denied connection must not sit
    // in Conat's sign-in wait or send later after the caller has given up.
    await waitForExternalSignIn(client);
    submissionStarted = true;
    const response = await withTimeout(
      client.request(
        externalAgentSubject(account_id, installation_id),
        request,
        {
          timeout: 50_000,
          waitForInterest: false,
        },
      ),
      50_000,
      "external agent RPC deadline exceeded",
    );
    if (isAgentRpcAdmissionCapacityResponse(response.data))
      throw agentRpcAdmissionCapacityError();
    if (response.data?.error) throw new Error(response.data.error);
    const result = response.data?.result;
    if (request.action === "destinations") {
      if (!result || !Array.isArray(result.peers) || result.peers.length > 64)
        throw new Error("invalid external destination response");
    } else if (request.action === "prepare-attachments")
      validateAgentRpcPreparation(result, request);
    else if (request.action === "broadcast")
      validateAgentRpcBroadcastOutcome(result, request);
    else if (request.action === "inbox") {
      if (!Array.isArray(result) || result.length > (request.limit ?? 50))
        throw new Error("invalid external inbox response");
      for (const message of result) {
        if (
          typeof message?.message_id !== "string" ||
          typeof message?.attempt_id !== "string" ||
          typeof message?.agent_network_id !== "string" ||
          typeof message?.body !== "string" ||
          typeof message?.created_at !== "string" ||
          typeof message?.expires_at !== "string" ||
          !message?.source ||
          (message.attachments !== undefined &&
            (!Array.isArray(message.attachments) ||
              message.attachments.length > 16 ||
              message.attachments.some(
                (file) =>
                  typeof file?.name !== "string" ||
                  !Number.isSafeInteger(file?.size) ||
                  typeof file?.sha256 !== "string",
              )))
        )
          throw new Error("invalid external inbox message");
      }
    } else if (request.action === "inbox-attachment") {
      if (
        result?.message_id !== request.message_id ||
        result?.index !== request.index ||
        !Number.isInteger(result?.count) ||
        result.count < 1 ||
        result.count > 16 ||
        typeof result?.name !== "string" ||
        !Number.isSafeInteger(result?.size) ||
        typeof result?.sha256 !== "string" ||
        !(result?.data instanceof Uint8Array)
      )
        throw new Error("invalid external inbox attachment");
    } else if (request.action === "ack-inbox") {
      if (
        result?.acknowledged !== true ||
        result?.message_id !== request.message_id ||
        // An older server returns no message; a newer one, the one acknowledged.
        (result.message !== undefined &&
          (result.message?.message_id !== request.message_id ||
            typeof result.message?.body !== "string"))
      )
        throw new Error("invalid external inbox acknowledgment");
    } else if (request.action === "propose-network") {
      if (
        result?.proposal_id !== request.proposal_id ||
        result?.state === undefined
      )
        throw new Error("invalid network proposal response");
    } else validateAgentRpcOutcome(result, request);
    return result;
  } catch (error) {
    if (
      isAgentRpcAdmissionCapacityError(error) &&
      (request.action === "send" || request.action === "prepare-attachments")
    )
      return rpcOutcome(request, "rejected", {
        code: AGENT_RPC_ADMISSION_CAPACITY_CODE,
        chat_effect: "none",
        reason: (error as Error).message,
      });
    if (!submissionStarted && request.action === "send")
      return rpcOutcome(request, "rejected", {
        chat_effect: "none",
        reason: `External agent sign-in unavailable (${agentRpcErrorCause(error)}); no submission attempted.`,
      });
    if (request.action === "prepare-attachments")
      return rpcOutcome(request, "rejected", {
        code: "attachment_preparation_unavailable",
        chat_effect: "none",
        reason:
          "Preparation not acknowledged; no bytes or message were sent. Startup may still finish.",
      });
    if (request.action === "withdraw")
      return rpcOutcome(request, "unknown", {
        reason: `No authoritative response (${agentRpcErrorCause(error)}); inspect to see whether it was withdrawn.`,
      });
    if (request.action === "send" || request.action === "inspect")
      return rpcOutcome(request, "unknown", {
        reason: `No authoritative response (${agentRpcErrorCause(error)}); inspect before explicitly retrying. Work may have been accepted.`,
      });
    throw error;
  } finally {
    client.close();
  }
}

export async function resolveExternalAgentName(
  profile: string,
  name: string,
  agentNetworkId?: string,
): Promise<ResolvedAgentDestination> {
  const destinations = (await sendExternalAgentMessage(profile, {
    version: 3,
    action: "destinations",
  })) as AgentNetworkDiscovery;
  return resolveExternalAgentNameIn(destinations, name, agentNetworkId);
}

/**
 * The peer an external agent names, among those in the requested network:
 * by the same rules as `agent send` from a project (registered name, an
 * external agent's handle or label, a member id), so every name `agent
 * destinations` shows works here too.
 */
export function resolveExternalAgentNameIn(
  destinations: AgentNetworkDiscovery,
  name: string,
  agentNetworkId?: string,
): ResolvedAgentDestination {
  return resolveAgentName(
    name,
    {
      ...destinations,
      peers: destinations.peers.filter(({ networks }) =>
        networks.some((network) =>
          matchesAgentNetwork(network, agentNetworkId),
        ),
      ),
    },
    [],
    agentNetworkId,
  );
}
