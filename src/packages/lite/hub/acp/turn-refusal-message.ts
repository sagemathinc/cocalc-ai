/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

// A queued agent turn the hub refuses to run (its network authorization) is
// shown in the recipient's chat. Say why in words; keep the code for support,
// not the transport details callHub adds.
const REASONS: Record<string, string> = {
  network_stale:
    "its Agent Network changed after the message was sent (a member was removed, or the network was paused, closed or its delivery changed), so it was not run; ask the sender to send it again",
  network_paused: "its Agent Network is paused",
  network_closed: "its Agent Network is closed",
  not_a_member: "the sender or this agent is no longer in the Agent Network",
  approval_required: "the Agent Network needs approval on the Agents page",
  account_disabled: "agent messaging is turned off for this account",
  agent_unavailable: "the sending agent is no longer available",
  principal_mismatch: "the message belongs to a different account",
};

export function agentTurnRefusalMessage(err: unknown): string {
  const raw = `${(err as any)?.message ?? err ?? ""}`;
  const code = raw.match(/^(?:Error:\s*)?([a-z_]+)\b/)?.[1];
  const reason = code ? REASONS[code] : undefined;
  return reason
    ? `This agent turn could not run: ${reason} (${code}).`
    : `This agent turn could not run: ${raw}`;
}
