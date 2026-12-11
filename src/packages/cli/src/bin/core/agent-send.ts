/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

// One message to one network peer, sent with this runtime's agent identity.
// Shared by `cocalc agent send` and `cocalc project chat send --to/--rpc`.

import { agentRpcTurnSummary } from "@cocalc/conat/agents/rpc-turn";
import { randomUUID } from "node:crypto";
import type { AgentSelf } from "@cocalc/conat/agents/protocol";
import { requireUuid } from "@cocalc/conat/agents/protocol";
import type { AgentNetworkDiscovery } from "@cocalc/conat/agents/personal";
import type {
  AgentRpcBroadcastOutcome,
  AgentRpcOutcome,
  AgentRpcPreparation,
  AgentRpcRequest,
  AgentRpcSend,
  AgentRpcTarget,
} from "@cocalc/conat/agents/rpc";
import {
  agentRpcRetryable,
  agentRpcSourceKey,
  isExternalAgentSource,
  rpcOutcome,
  validateAgentRpcPreparation,
} from "@cocalc/conat/agents/rpc";
import { agentRpcErrorCause } from "./agent-rpc-cause";
import { encodeAgentMessageRuntimeEvent } from "@cocalc/conat/agents/runtime-events";
import { sendIdentityMessage } from "./agent-message";
import {
  resolveExternalAgentName,
  sendExternalAgentMessage,
} from "./external-agent-message";
import {
  readAgentAttachmentSnapshots,
  readAgentFileReferences,
} from "./agent-attachments";
import { resolveRuntimeAgentName } from "./agent-destination";

export interface AgentSendOptions {
  body: string;
  /** Peer name from discovery (or a selected @mention). */
  to?: string;
  /** Registered agent id; requires agentNetwork. */
  toAgent?: string;
  agentNetwork?: string;
  attach?: string[];
  attemptId?: string;
  externalAgent?: string;
  api?: string;
  /** Be told if the recipient's turn ends without replying. */
  reportNoReply?: boolean;
}

export interface AgentSendResult {
  outcome: AgentRpcOutcome;
  /** The enrolled external-agent profile the message was sent as, if any. */
  external_agent?: string;
  target_name?: string;
  project_title?: string;
  agent_network_title: string;
  delivery_mode?: string;
}

/** The error code of a send that failed before the message was submitted:
 * nothing was sent, so it is safe to fix the cause and send again. */
export const AGENT_SEND_NOT_SUBMITTED = "agent_send_not_submitted";

/**
 * Sends one message and returns its outcome for this attempt (accepted,
 * rejected or unknown). A failure once submission has started becomes an
 * unknown outcome (it may have been sent). It throws only before
 * submission, with code AGENT_SEND_NOT_SUBMITTED and `cli_details.submitted`
 * false: only that error proves nothing was sent. A caller's own later
 * failure (writing the result, say) proves nothing either way: the message
 * may have been delivered, so inspect before sending again.
 */
export async function sendAgentMessage(
  opts: AgentSendOptions,
): Promise<AgentSendResult> {
  const attemptId = opts.attemptId || randomUUID();
  const stage: AgentSendStage = { submitting: false };
  try {
    return await sendAgentMessageAttempt({ ...opts, attemptId }, stage);
  } catch (err) {
    if (!stage.submitting) throw agentSendNotSubmitted(err, attemptId);
    // Not expected (the transports turn every failure of the send itself
    // into an outcome), but it may have been sent: unknown, never "not
    // submitted", and never a bare error.
    if (!stage.request || !stage.result) throw err;
    return stage.result(
      rpcOutcome(stage.request, "unknown", {
        reason: `Failed after submission started (${agentRpcErrorCause(err)}); it may have been sent: inspect before sending again`,
      }),
    );
  }
}

interface AgentSendStage {
  submitting: boolean;
  /** Set before submitting: what an unknown outcome is built from. */
  request?: AgentRpcSend;
  result?: (outcome: AgentRpcOutcome) => AgentSendResult;
}

export function agentSendNotSubmitted(err: unknown, attempt_id: string) {
  const message = err instanceof Error ? err.message : `${err}`;
  const cause =
    err && typeof err === "object" && (err as any).code != null
      ? `${(err as any).code}`
      : undefined;
  return Object.assign(new Error(message), {
    code: AGENT_SEND_NOT_SUBMITTED,
    cli_details: {
      outcome: "rejected" as const,
      chat_effect: "none" as const,
      submitted: false,
      attempt_id,
      ...(cause ? { cause_code: cause } : {}),
      hint: "Nothing was sent: fix the cause and send again.",
    },
  });
}

async function sendAgentMessageAttempt(
  opts: AgentSendOptions & { attemptId: string },
  stage: AgentSendStage,
): Promise<AgentSendResult> {
  if ((!opts.toAgent && !opts.to) || (opts.toAgent && opts.to))
    throw new Error("Name exactly one recipient: a peer name or --to-agent ID");
  if (opts.toAgent) requireUuid(opts.toAgent, "to-agent");
  const attempt_id = opts.attemptId;
  requireUuid(attempt_id, "attempt-id");
  const send = (request: AgentRpcRequest) =>
    opts.externalAgent
      ? sendExternalAgentMessage(opts.externalAgent, request)
      : sendIdentityMessage(request, opts.api);
  let target: AgentRpcTarget;
  let targetName: string | undefined;
  let projectTitle: string | undefined;
  let deliveryMode: string | undefined;
  let agent_network_id: string;
  let agent_network_title: string;
  if (opts.to) {
    const resolved = opts.externalAgent
      ? await resolveExternalAgentName(
          opts.externalAgent,
          opts.to,
          opts.agentNetwork,
        )
      : await resolveRuntimeAgentName(opts.to, opts.api, opts.agentNetwork);
    target = resolved.target;
    targetName = opts.to.trim().replace(/^@/, "");
    projectTitle = resolved.project_title;
    deliveryMode = resolved.delivery_mode;
    agent_network_id = resolved.agent_network_id;
    agent_network_title = resolved.agent_network_title;
  } else {
    if (!opts.agentNetwork)
      throw new Error(
        "--to-agent requires --agent-network with the exact network title",
      );
    const destinations = (await send({
      version: 3,
      action: "destinations",
    })) as AgentNetworkDiscovery;
    const destination = destinations.peers.find(
      ({ member }) =>
        member.kind === "registered" &&
        member.endpoint.agent_id === opts.toAgent,
    );
    if (!destination || destination.member.kind !== "registered")
      throw new Error(
        "Target is not a registered network member; no submission attempted",
      );
    const networks = destination.networks.filter(
      (network) =>
        network.agent_network_id === opts.agentNetwork ||
        network.title === opts.agentNetwork,
    );
    if (networks.length !== 1)
      throw new Error(
        "--agent-network must identify one exact network title; no submission attempted",
      );
    target = destination.member.endpoint;
    targetName = destination.member.name;
    projectTitle = destination.member.project_title;
    deliveryMode = networks[0].delivery_mode;
    agent_network_id = networks[0].agent_network_id;
    agent_network_title = networks[0].title;
  }
  if (opts.reportNoReply) {
    // Only a turn the message starts on its own can be reported (the hub
    // signs reports for queued delivery, between project agents).
    const why =
      opts.externalAgent || isExternalAgentSource(target)
        ? `external network members never get turn reports (no turn starts there). Send without it; then \`cocalc agent rpc inspect\` with the attempt id says whether they have read it`
        : deliveryMode !== "queued"
          ? `Agent Network "${agent_network_title}" delivers ${deliveryMode ?? "live"}, into the recipient's running turn, so no report can arrive`
          : undefined;
    if (why)
      throw new Error(
        `--report-no-reply is not possible here: ${why}; no message was sent`,
      );
  }
  // Before waiting: a shell or tool that times out still has what it needs
  // to learn what happened, without sending again.
  process.stderr.write(
    `Sending (attempt ${attempt_id}). If this is cut off, check without resending: ${agentRpcInspectCommand(attempt_id, agent_network_id, target, opts.externalAgent)}\n`,
  );
  const result = (outcome: AgentRpcOutcome): AgentSendResult => ({
    outcome,
    ...(opts.externalAgent ? { external_agent: opts.externalAgent } : {}),
    ...(targetName ? { target_name: targetName } : {}),
    ...(projectTitle ? { project_title: projectTitle } : {}),
    agent_network_title,
    ...(deliveryMode ? { delivery_mode: deliveryMode } : {}),
  });
  let file_references;
  let snapshots:
    | Awaited<ReturnType<typeof readAgentAttachmentSnapshots>>
    | undefined;
  if (opts.attach?.length) {
    // An external member has no project: it gets copies, kept with the
    // message in its inbox.
    const self =
      opts.externalAgent || isExternalAgentSource(target)
        ? undefined
        : ((await sendIdentityMessage(
            { action: "whoami" },
            opts.api,
          )) as AgentSelf);
    if (
      isExternalAgentSource(target) ||
      self?.identity?.project_id !== target.project_id
    ) {
      snapshots = await readAgentAttachmentSnapshots(opts.attach);
    } else {
      const metadata = await readAgentFileReferences(opts.attach);
      if (metadata.kind !== "project-files")
        throw new Error("invalid file references");
      file_references = metadata.files;
    }
  }
  const request: AgentRpcSend = {
    version: 3,
    attempt_id,
    agent_network_id,
    target,
    body: opts.body,
    ...(file_references ? { file_references } : {}),
  };
  if (snapshots) {
    if (snapshots.metadata.kind !== "snapshots")
      throw new Error("invalid snapshot metadata");
    request.snapshot_manifest = snapshots.metadata.files;
    const ready = (await send({
      ...request,
      action: "prepare-attachments",
    })) as AgentRpcPreparation;
    validateAgentRpcPreparation(ready, request);
    if (ready.outcome !== "prepared") return result(ready);
    request.attachment_reservation = ready.reservation_id;
    if (ready.expires_at <= Date.now())
      throw new Error(
        "Attachment preparation expired before transfer; no message was sent",
      );
  }
  stage.request = request;
  stage.result = result;
  stage.submitting = true;
  const outcome = (await send({
    ...request,
    ...(opts.reportNoReply ? { report_no_reply: true as const } : {}),
    action: "send",
    ...(snapshots ? { snapshot_payload: snapshots.files } : {}),
  })) as AgentRpcOutcome;
  if (
    process.env.COCALC_CLI_AGENT_MODE === "1" &&
    process.env.COCALC_CODEX_CHAT_PATH &&
    process.env.COCALC_CODEX_THREAD_ID
  ) {
    writeRuntimeEvent(
      encodeAgentMessageRuntimeEvent({
        version: 1,
        type: "agent-message",
        direction: "outgoing",
        target,
        ...(targetName ? { target_name: targetName } : {}),
        body: opts.body,
        agent_network_id,
        agent_network_title,
        attempt_id,
        outcome: outcome.outcome,
        observed_at: outcome.observed_at,
        ...(outcome.reason ? { reason: outcome.reason } : {}),
        ...(outcome.chat_effect ? { chat_effect: outcome.chat_effect } : {}),
      }),
    );
  }
  return result(outcome);
}

/** A runtime event is a courtesy for the chat UI: failing to write it must
 * not turn a known outcome into an error. */
function writeRuntimeEvent(line: string): void {
  try {
    process.stderr.write(line);
  } catch {
    // the outcome itself is still returned
  }
}

/** The exact `agent rpc inspect` command for one attempt (project agent or
 * external member), to learn its outcome without sending again. */
export function agentRpcInspectCommand(
  attempt_id: string,
  agent_network_id: string,
  target: AgentRpcTarget,
  externalAgent?: string,
): string {
  const where = isExternalAgentSource(target)
    ? `--target-account ${target.account_id} --target-installation ${target.installation_id}`
    : `--target-project ${target.project_id}`;
  const profile = externalAgent
    ? ` --external-agent ${JSON.stringify(externalAgent)}`
    : "";
  return `cocalc agent rpc inspect ${attempt_id} --agent-network ${agent_network_id} --to-agent ${target.agent_id} ${where}${profile}`;
}

/** Exit status for a send outcome: 0 accepted, 2 rejected, 3 unknown.
 * (1 is an error thrown before submission: nothing was sent.) */
export function agentSendExitCode(outcome: AgentRpcOutcome["outcome"]) {
  return outcome === "accepted" ? 0 : outcome === "rejected" ? 2 : 3;
}

/** One plain sentence on what happened and what to do next. */
export function agentSendSummary(result: AgentSendResult): string {
  const { outcome } = result;
  const who = `@${result.target_name ?? "the recipient"}${
    result.project_title ? ` (${result.project_title})` : ""
  }`;
  const network = `Agent Network "${result.agent_network_title}"`;
  if (outcome.outcome === "accepted" && isExternalAgentSource(outcome.target))
    return `Delivered to ${who} via ${network}: saved in their external inbox. No turn starts; they see it when they next read their inbox, and any reply arrives as a new message in your thread.`;
  if (outcome.outcome === "accepted") {
    const turn =
      outcome.operation?.disposition === "steered"
        ? "it was added to their running turn"
        : outcome.operation?.disposition === "queued"
          ? "their turn is queued behind their current work"
          : outcome.operation?.disposition === "running"
            ? "their turn started"
            : "their turn was started or queued";
    return `Delivered to ${who} via ${network}: saved in their thread and ${turn}. Accepted means admitted, not finished; a reply, if they send one, arrives as a new message in your thread.`;
  }
  const why = outcome.reason ?? outcome.code ?? "no reason given";
  if (outcome.outcome === "rejected")
    return `Not delivered to ${who} via ${network}: ${why}.${
      outcome.chat_effect === "saved"
        ? " The message was saved in their thread, but no turn started."
        : " Nothing was saved."
    }${
      agentRpcRetryable(outcome)
        ? " Busy, so it is safe to send again after a few seconds (retryable)."
        : ""
    }`;
  const target = outcome.target;
  const inspect = ` Check without resending: ${agentRpcInspectCommand(
    outcome.attempt_id,
    outcome.agent_network_id,
    target,
    result.external_agent,
  )}.`;
  return `UNCONFIRMED: delivery to ${who} via ${network} is not known (${why}). It may still run, so do not resend automatically.${inspect} A deliberate retry needs a new --attempt-id.`;
}

export interface AgentBroadcastRecipient {
  /** From the destination list the CLI resolved, never from the reply. */
  name: string;
  target: AgentRpcTarget;
  attempt_id?: string;
  outcome: AgentRpcOutcome["outcome"];
  code?: AgentRpcOutcome["code"];
  chat_effect?: AgentRpcOutcome["chat_effect"];
  retryable: boolean;
}

/** One result per requested target, in order; a missing one is unknown. */
export function agentBroadcastRecipients(
  targets: AgentRpcTarget[],
  names: (string | undefined)[],
  result: AgentRpcBroadcastOutcome,
): AgentBroadcastRecipient[] {
  const children = Array.isArray(result?.children) ? [...result.children] : [];
  return targets.map((target, index) => {
    const key = agentRpcSourceKey(target);
    const at = children.findIndex(
      (child) => agentRpcSourceKey(child.target) === key,
    );
    const child = at < 0 ? undefined : children.splice(at, 1)[0];
    return {
      name: names[index] ?? key,
      target,
      ...(child ? { attempt_id: child.attempt_id } : {}),
      outcome: child?.outcome ?? "unknown",
      ...(child?.code ? { code: child.code } : {}),
      ...(child?.chat_effect ? { chat_effect: child.chat_effect } : {}),
      retryable: child ? agentRpcRetryable(child) : false,
    };
  });
}

/**
 * Exit status for a broadcast, like `agent send`: 0 only if every recipient
 * accepted; 3 if any is unknown (inspect, do not resend); otherwise 2.
 */
export function agentBroadcastExitCode(
  recipients: AgentBroadcastRecipient[],
): number {
  if (recipients.every(({ outcome }) => outcome === "accepted")) return 0;
  return recipients.some(({ outcome }) => outcome === "unknown") ? 3 : 2;
}

export function agentBroadcastSummary(
  recipients: AgentBroadcastRecipient[],
): string {
  const list = (items: AgentBroadcastRecipient[]) =>
    items.map(({ name }) => `@${name}`).join(", ");
  const accepted = recipients.filter(({ outcome }) => outcome === "accepted");
  const busy = recipients.filter(({ retryable }) => retryable);
  const refused = recipients.filter(
    ({ outcome, retryable }) => outcome === "rejected" && !retryable,
  );
  const unknown = recipients.filter(({ outcome }) => outcome === "unknown");
  const parts = [
    `Delivered to ${accepted.length} of ${recipients.length}${accepted.length ? `: ${list(accepted)}` : ""}.`,
  ];
  if (busy.length)
    parts.push(
      `Busy, nothing saved (retryable): ${list(busy)}; send to each again with agent send after a few seconds.`,
    );
  if (refused.length)
    parts.push(`Not delivered (not retryable): ${list(refused)}.`);
  if (unknown.length)
    parts.push(
      `UNCONFIRMED: ${list(unknown)}; it may still run, so do not resend automatically.`,
    );
  if (accepted.length < recipients.length)
    parts.push(
      "Repeating this --broadcast-id returns this same result and sends nothing.",
    );
  return parts.join(" ");
}

/** One line for `agent rpc withdraw`. */
export function agentRpcWithdrawSummary(outcome: AgentRpcOutcome): string {
  if (outcome.outcome === "accepted")
    // A turn held after it started (e.g. at a usage limit) may already
    // have acted: only its continuation is stopped.
    return outcome.turn?.started_at != null
      ? `Withdrawn: it will not resume, and you will get no report about it. Its earlier attempt had already started${outcome.turn.tool_ran === false ? " (it ran no tools)" : " and may have run tools"}: check what it did before sending it again.`
      : "Withdrawn: the recipient will not run it, and you will get no report about it.";
  if (outcome.outcome === "rejected")
    return `Not withdrawn: ${outcome.reason ?? "it can no longer be withdrawn"}${outcome.turn ? ` ${agentRpcTurnSummary(outcome.turn)}` : ""}`;
  return `Unknown: ${outcome.reason ?? "no answer"}. Check with agent rpc inspect.`;
}

/** One plain sentence for `agent rpc inspect`: where the turn is, if known. */
export function agentRpcInspectSummary(outcome: AgentRpcOutcome): string {
  if (outcome.turn) return agentRpcTurnSummary(outcome.turn);
  // An external member: no turn starts; it reads its inbox.
  if (outcome.inbox)
    return outcome.inbox.state === "acknowledged"
      ? `Read: the external agent acknowledged it at ${outcome.inbox.acknowledged_at}. A reply, if it sends one, arrives as a new message in your thread.`
      : `Not read yet: it is waiting in the external agent's inbox until ${outcome.inbox.expires_at}.`;
  const why = outcome.reason ?? outcome.code ?? "no reason given";
  if (outcome.outcome === "accepted")
    return outcome.operation?.disposition === "steered"
      ? "Admitted into the recipient's running turn; it has no turn of its own to report."
      : "Admitted; the recipient's host has no record of its turn (an older host, or a message added to a running turn).";
  if (outcome.outcome === "rejected") return `Not delivered: ${why}.`;
  return `Unknown: ${why}. Nothing shows it was admitted; it may still run, so do not resend automatically.`;
}
