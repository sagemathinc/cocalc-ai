/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  changeAgentNetworkMembers,
  findAgentNetwork,
  listAllAgentNetworks,
  type AgentNetworkHub,
} from "./agent-networks";

const endpoint = (agent_id: string, project_id = "p1") => ({
  project_id,
  agent_id,
});

function named(name: string, agent_id: string) {
  return {
    account_id: "a",
    name,
    endpoint: endpoint(agent_id),
    path: "x.chat",
    thread_id: "t",
    available: true,
    updated_at: "",
  } as any;
}

function network(
  id: string,
  title: string,
  members: Array<{ name: string; agent_id: string; removed?: boolean }>,
) {
  return {
    agent_network_id: id,
    account_id: "a",
    title,
    state: "active",
    delivery_mode: "live",
    generation: "1",
    created_by: "a",
    created_at: "",
    updated_at: "",
    members: members.map((member, i) => ({
      kind: "registered",
      member_id: `m${i}-${member.agent_id}`,
      endpoint: endpoint(member.agent_id),
      name: member.name,
      available: true,
      added_at: "",
      removed_at: member.removed ? "2026-12-01" : null,
    })),
  } as any;
}

function fakeHub({
  networks,
  agents,
  fail,
}: {
  networks: any[];
  agents: any[];
  fail?: (opts: any) => Error | undefined;
}) {
  const calls: any[] = [];
  const hub: AgentNetworkHub = {
    agent: {
      listAgentNetworks: async ({ cursor }) =>
        // two pages, to check pagination
        cursor
          ? ({ networks: networks.slice(1), next_cursor: undefined } as any)
          : ({ networks: networks.slice(0, 1), next_cursor: "page2" } as any),
      listNamedAgents: async () => ({ agents }),
      updateAgentNetwork: async (opts) => {
        calls.push(opts);
        const err = fail?.(opts);
        if (err) throw err;
        return networks[0];
      },
    },
  };
  return { hub, calls };
}

const networks = [
  network("n1", "Sagebrush", [
    { name: "alice", agent_id: "aa" },
    { name: "gone", agent_id: "gg", removed: true },
  ]),
  network("n2", "cocalc", [{ name: "bob", agent_id: "bb" }]),
];
const agents = [
  named("alice", "aa"),
  named("bob", "bb"),
  named("carol", "cc"),
  named("dave", "dd"),
  named("gone", "gg"),
];

test("lists every page of networks", async () => {
  const { hub } = fakeHub({ networks, agents });
  const all = await listAllAgentNetworks(hub);
  assert.deepEqual(
    all.map((n) => n.title),
    ["Sagebrush", "cocalc"],
  );
});

test("finds a network by id or by title, case-insensitively", () => {
  assert.equal(findAgentNetwork(networks, "n2").title, "cocalc");
  assert.equal(findAgentNetwork(networks, "SAGEBRUSH").agent_network_id, "n1");
  assert.throws(() => findAgentNetwork(networks, "nope"), /no Agent Network/);
  const twins = [network("x", "Same", []), network("y", "same", [])];
  assert.throws(() => findAgentNetwork(twins, "same"), /more than one/);
});

test("adds a batch, reporting each member, and never stops at an unknown name", async () => {
  const { hub, calls } = fakeHub({ networks, agents });
  const result = await changeAgentNetworkMembers(hub, {
    network: "sagebrush",
    members: ["@carol", "alice", "nobody", "dave", "carol", "gone"],
    action: "add",
  });
  assert.equal(result.agent_network_id, "n1");
  assert.deepEqual(
    result.results.map(({ member, status }) => [member, status]),
    [
      ["@carol", "added"],
      ["alice", "already-member"],
      ["nobody", "unknown"],
      ["dave", "added"],
      // "carol" repeats "@carol": skipped
      // a removed member can be added again
      ["gone", "added"],
    ],
  );
  assert.equal(result.ok, false);
  assert.deepEqual(
    calls.map((call) => [call.action, call.member.endpoint.agent_id]),
    [
      ["add-member", "cc"],
      ["add-member", "dd"],
      ["add-member", "gg"],
    ],
  );
  assert.ok(calls.every((call) => call.agent_network_id === "n1"));
  assert.equal(new Set(calls.map((call) => call.request_id)).size, 3);
});

test("removes by member name, and reports one that isn't a member", async () => {
  const { hub, calls } = fakeHub({ networks, agents });
  const result = await changeAgentNetworkMembers(hub, {
    network: "Sagebrush",
    members: ["alice", "bob"],
    action: "remove",
  });
  assert.deepEqual(
    result.results.map(({ member, status }) => [member, status]),
    [
      ["alice", "removed"],
      ["bob", "not-a-member"],
    ],
  );
  assert.equal(result.ok, true);
  assert.deepEqual(
    calls.map((call) => call.action),
    ["remove-member"],
  );
});

test("a refused change is reported and the rest continue", async () => {
  const { hub, calls } = fakeHub({
    networks,
    agents,
    fail: (opts) =>
      opts.member.endpoint.agent_id === "cc"
        ? new Error("member limit reached")
        : undefined,
  });
  const result = await changeAgentNetworkMembers(hub, {
    network: "n1",
    members: ["carol", "dave"],
    action: "add",
  });
  assert.deepEqual(
    result.results.map(({ member, status, error }) => [member, status, error]),
    [
      ["carol", "failed", "member limit reached"],
      ["dave", "added", undefined],
    ],
  );
  assert.equal(result.ok, false);
  assert.equal(calls.length, 2);
});

test("a fresh-auth refusal mid-batch says what was already changed", async () => {
  const { hub, calls } = fakeHub({
    networks,
    agents,
    fail: (opts) =>
      opts.member.endpoint.agent_id === "dd"
        ? Object.assign(new Error("fresh authentication required"), {
            code: "fresh_auth_required",
          })
        : undefined,
  });
  await assert.rejects(
    changeAgentNetworkMembers(hub, {
      network: "n1",
      members: ["carol", "dave", "gone"],
      action: "add",
    }),
    (err: any) =>
      err.code === "fresh_auth_required" &&
      /before it: carol: added; not done: dave, gone/.test(err.message),
  );
  assert.equal(calls.length, 2);
});

// Review (#1720): an earlier non-change result must stay reported, and a
// repeat of a handled name is not "not done".
test("a fresh-auth stop reports every handled member and de-duplicates what's left", async () => {
  const { hub, calls } = fakeHub({
    networks,
    agents,
    fail: (opts) =>
      opts.member.endpoint.agent_id === "dd"
        ? Object.assign(new Error("fresh authentication required"), {
            code: "fresh_auth_required",
          })
        : undefined,
  });
  await assert.rejects(
    changeAgentNetworkMembers(hub, {
      network: "n1",
      members: ["nobody", "carol", "dave", "@carol", "gone", "Gone"],
      action: "add",
    }),
    (err: any) => {
      assert.equal(err.code, "fresh_auth_required");
      assert.match(
        err.message,
        /before it: nobody: unknown, carol: added; not done: dave, gone\)$/,
      );
      assert.deepEqual(
        err.results.map(({ member, status }) => [member, status]),
        [
          ["nobody", "unknown"],
          ["carol", "added"],
        ],
      );
      assert.deepEqual(err.not_done, ["dave", "gone"]);
      return true;
    },
  );
  assert.equal(calls.length, 2);
});

test("a fresh-auth refusal stops the batch and is thrown (so the CLI says how to elevate)", async () => {
  const { hub, calls } = fakeHub({
    networks,
    agents,
    fail: () =>
      Object.assign(new Error("fresh authentication required"), {
        code: "fresh_auth_required",
      }),
  });
  await assert.rejects(
    changeAgentNetworkMembers(hub, {
      network: "n1",
      members: ["carol", "dave"],
      action: "add",
    }),
    (err: any) =>
      err.code === "fresh_auth_required" &&
      /before it: none; not done: carol, dave/.test(err.message),
  );
  assert.equal(calls.length, 1);
});
