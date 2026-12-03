/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

// `cocalc agent network ...`: list Agent Networks, their members, and add or
// remove members in a batch. The hub applies the same checks as the Agents
// page (an account session, not an agent; fresh auth for changes).

import { randomUUID } from "node:crypto";
import type {
  AgentNetwork,
  AgentNetworkDirectory,
  AgentNetworkMember,
  AgentNetworkMemberLocator,
  NamedAgent,
} from "@cocalc/conat/agents/personal";
import { findNamedAgent } from "./agent-create";
import { isFreshAuthRequiredError } from "./interactive-auth-login";

export interface AgentNetworkHub {
  agent: {
    listAgentNetworks(opts: {
      limit?: number;
      cursor?: string;
    }): Promise<AgentNetworkDirectory>;
    listNamedAgents(opts: {}): Promise<{ agents?: NamedAgent[] }>;
    updateAgentNetwork(opts: {
      request_id: string;
      agent_network_id: string;
      action: "add-member" | "remove-member";
      member: AgentNetworkMemberLocator;
    }): Promise<AgentNetwork>;
  };
}

const PAGE = 100;

/** Every network of the account (all pages). */
export async function listAllAgentNetworks(
  hub: AgentNetworkHub,
): Promise<AgentNetwork[]> {
  const networks: AgentNetwork[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 1000; page++) {
    const directory = await hub.agent.listAgentNetworks({
      limit: PAGE,
      ...(cursor ? { cursor } : {}),
    });
    networks.push(...(directory?.networks ?? []));
    cursor = directory?.next_cursor;
    if (!cursor) break;
  }
  return networks;
}

export function activeMembers(network: AgentNetwork): AgentNetworkMember[] {
  return (network.members ?? []).filter((member) => !member.removed_at);
}

/** A network by its exact id, or its title (case-insensitive, unique). */
export function findAgentNetwork(
  networks: readonly AgentNetwork[],
  ref: string,
): AgentNetwork {
  const wanted = `${ref ?? ""}`.trim();
  const byId = networks.find((network) => network.agent_network_id === wanted);
  if (byId) return byId;
  const byTitle = networks.filter(
    (network) => network.title.toLowerCase() === wanted.toLowerCase(),
  );
  if (byTitle.length === 1) return byTitle[0];
  if (byTitle.length > 1) {
    throw new Error(
      `more than one network is titled "${wanted}"; use its id: ${byTitle
        .map((network) => network.agent_network_id)
        .join(", ")}`,
    );
  }
  throw new Error(
    `no Agent Network "${wanted}" (see: cocalc agent network list)`,
  );
}

export function networkSummary(network: AgentNetwork) {
  return {
    agent_network_id: network.agent_network_id,
    title: network.title,
    state: network.state,
    delivery_mode: network.delivery_mode,
    members: activeMembers(network).length,
  };
}

export function memberSummary(member: AgentNetworkMember) {
  if (member.kind === "registered") {
    return {
      kind: member.kind,
      member_id: member.member_id,
      name: member.name ?? null,
      agent_id: member.endpoint.agent_id,
      project_id: member.endpoint.project_id,
      project_title: member.project_title ?? null,
      available: member.available,
      added_at: member.added_at,
    };
  }
  return {
    kind: member.kind,
    member_id: member.member_id,
    name: member.label,
    available: member.available,
    added_at: member.added_at,
  };
}

function normalizedRef(ref: string): string {
  return `${ref ?? ""}`.trim().replace(/^@/, "").toLowerCase();
}

/** An active member of the network named by a member's name, label or id. */
export function findNetworkMember(
  network: AgentNetwork,
  ref: string,
): AgentNetworkMember | undefined {
  const wanted = normalizedRef(ref);
  return activeMembers(network).find((member) =>
    member.kind === "registered"
      ? `${member.name ?? ""}`.toLowerCase() === wanted ||
        member.member_id.toLowerCase() === wanted ||
        member.endpoint.agent_id.toLowerCase() === wanted
      : member.label.toLowerCase() === wanted ||
        member.member_id.toLowerCase() === wanted,
  );
}

function locatorOf(member: AgentNetworkMember): AgentNetworkMemberLocator {
  return member.kind === "registered"
    ? { kind: "registered", endpoint: member.endpoint }
    : {
        kind: "external",
        agent_id: member.source.agent_id,
        installation_id: member.source.installation_id,
      };
}

export type MemberChangeStatus =
  | "added"
  | "removed"
  | "already-member"
  | "not-a-member"
  | "unknown"
  | "failed";

export interface MemberChangeResult {
  member: string;
  status: MemberChangeStatus;
  error?: string;
}

/**
 * Add or remove each named member, one request each, and report each one: an
 * unknown name or a refused change doesn't stop the others. A fresh-auth
 * refusal does (every later change would get it too): it is thrown, so the
 * CLI says how to elevate.
 */
export async function changeAgentNetworkMembers(
  hub: AgentNetworkHub,
  {
    network: networkRef,
    members,
    action,
  }: { network: string; members: string[]; action: "add" | "remove" },
): Promise<{
  agent_network_id: string;
  title: string;
  ok: boolean;
  results: MemberChangeResult[];
}> {
  if (members.length === 0) throw new Error("name at least one member");
  const network = findAgentNetwork(await listAllAgentNetworks(hub), networkRef);
  const named =
    action === "add"
      ? ((await hub.agent.listNamedAgents({}))?.agents ?? [])
      : [];
  const results: MemberChangeResult[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < members.length; index++) {
    const ref = members[index];
    const key = normalizedRef(ref);
    if (seen.has(key)) continue;
    seen.add(key);
    const current = findNetworkMember(network, ref);
    let locator: AgentNetworkMemberLocator;
    if (action === "add") {
      if (current) {
        results.push({ member: ref, status: "already-member" });
        continue;
      }
      const agent = findNamedAgent(named, ref);
      if (!agent) {
        results.push({
          member: ref,
          status: "unknown",
          error: "not one of your named agents (see: cocalc agent names)",
        });
        continue;
      }
      if (findNetworkMember(network, agent.endpoint.agent_id)) {
        results.push({ member: ref, status: "already-member" });
        continue;
      }
      locator = { kind: "registered", endpoint: agent.endpoint };
    } else {
      if (!current) {
        results.push({ member: ref, status: "not-a-member" });
        continue;
      }
      locator = locatorOf(current);
    }
    try {
      await hub.agent.updateAgentNetwork({
        request_id: randomUUID(),
        agent_network_id: network.agent_network_id,
        action: action === "add" ? "add-member" : "remove-member",
        member: locator,
      });
      results.push({
        member: ref,
        status: action === "add" ? "added" : "removed",
      });
    } catch (err) {
      if (isFreshAuthRequiredError(err)) {
        // Report every member this batch already handled (with its status),
        // and the ones it didn't try: this one and later names, de-duplicated
        // as the loop does (a repeat of a handled name is not "not done").
        const later = new Set<string>();
        const notDone = [ref];
        for (const next of members.slice(index + 1)) {
          const nextKey = normalizedRef(next);
          if (seen.has(nextKey) || later.has(nextKey)) continue;
          later.add(nextKey);
          notDone.push(next);
        }
        const handled = results.map(
          ({ member, status }) => `${member}: ${status}`,
        );
        throw Object.assign(
          new Error(
            `${(err as any)?.message ?? err} (before it: ${handled.length ? handled.join(", ") : "none"}; not done: ${notDone.join(", ")})`,
          ),
          {
            code: "fresh_auth_required",
            agent_network_id: network.agent_network_id,
            results,
            not_done: notDone,
          },
        );
      }
      results.push({
        member: ref,
        status: "failed",
        error: `${(err as any)?.message ?? err}`,
      });
    }
  }
  return {
    agent_network_id: network.agent_network_id,
    title: network.title,
    ok: results.every(({ status }) =>
      ["added", "removed", "already-member", "not-a-member"].includes(status),
    ),
    results,
  };
}
