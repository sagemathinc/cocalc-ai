import { randomUUID } from "node:crypto";
import type { PoolClient } from "@cocalc/database/pool";
import { syncSchema } from "@cocalc/database/postgres/schema/sync";
import { SCHEMA } from "@cocalc/util/db-schema";
import type { AgentIdentity } from "@cocalc/conat/agents/protocol";
import type { AgentRpcBroadcast } from "@cocalc/conat/agents/rpc";
import { AgentStore } from "./store";
import { PersonalAgentStore } from "./personal-store";

const describeDb =
  process.env.COCALC_TEST_USE_PGLITE === "1" ? describe : describe.skip;

class TrackingAgentStore extends AgentStore {
  transactionDepth = 0;

  override async transaction<T>(
    fn: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    return super.transaction(async (client) => {
      this.transactionDepth++;
      const originalQuery = client.query.bind(client);
      const query = jest.spyOn(client, "query").mockImplementation(((
        sql,
        params,
      ) => {
        if (`${sql}`.includes("INSERT INTO agent_network_proposals")) {
          // Match pg's wire serializer; direct PGlite accepts raw JS arrays.
          params = params.map((value) =>
            require("pg/lib/utils").prepareValue(value),
          );
        }
        return originalQuery(sql, params);
      }) as typeof client.query);
      try {
        return await fn(client);
      } finally {
        query.mockRestore();
        this.transactionDepth--;
      }
    });
  }
}

describeDb("account-home Agent Networks", () => {
  const account = randomUUID();
  const project = randomUUID();
  const otherProject = randomUUID();
  const source = { project_id: project, agent_id: randomUUID() };
  const peer = { project_id: project, agent_id: randomUUID() };
  const secondPeer = { project_id: project, agent_id: randomUUID() };
  const remote = { project_id: otherProject, agent_id: randomUUID() };
  const run_id = randomUUID();
  const db = new TrackingAgentStore();
  const identityResult = async (_account: string, endpoint) =>
    ({
      ...endpoint,
      path: "/home/user/test.chat",
      thread_id: endpoint.agent_id,
      created_by: account,
    }) as AgentIdentity;
  const identity = jest.fn(identityResult);
  const principal = jest.fn(async () => account);
  const projectWasDeleted = jest.fn(async (_project: string) => false);
  const store = new PersonalAgentStore(
    db,
    identity,
    principal,
    async () => {},
    projectWasDeleted,
  );
  const tables = [
    "agent_personal_controls",
    "agent_personal_names",
    "agent_networks",
    "paired_computers",
    "computer_pairing_requests",
    "agent_network_members",
    "agent_network_mutations",
    "agent_network_activity",
    "agent_network_proposals",
    "agent_network_broadcasts",
    "agent_external_identities",
    "agent_external_installations",
    "agent_external_inbox",
  ];

  beforeAll(async () => {
    await syncSchema(
      Object.fromEntries(tables.map((name) => [name, SCHEMA[name]])),
    );
  });

  beforeEach(async () => {
    for (const table of tables.slice().reverse())
      await db.query(`DELETE FROM ${table}`);
    identity.mockReset().mockImplementation(identityResult);
    principal.mockReset().mockResolvedValue(account);
    for (const [endpoint, name] of [
      [source, "builder"],
      [peer, "reviewer"],
      [secondPeer, "tester"],
      [remote, "remote"],
    ] as const)
      await store.name(account, { endpoint, name });
  });

  test("hasName reports whether this account has the agent (for its participants)", async () => {
    expect(await store.hasName(account, source)).toBe(true);
    expect(await store.hasName(randomUUID(), source)).toBe(false);
    await store.retire(account, { endpoint: source });
    expect(await store.hasName(account, source)).toBe(false);
  });

  test("names carry the identity's stored theme once reconciled, so lists show it without the chat", async () => {
    identity.mockImplementation(async (owner, endpoint) => ({
      ...(await identityResult(owner, endpoint)),
      appearance:
        endpoint.agent_id === peer.agent_id
          ? { name: "Code Reviewer", thread_color: "#123456" }
          : null,
    }));
    try {
      // Listing reads only the snapshot; the project bay's change
      // notification (or the background repair) brings it up to date.
      await store.repair(account);
      const names = await store.names(account);
      expect(names.find((a) => a.name === "reviewer")?.appearance).toEqual({
        name: "Code Reviewer",
        thread_color: "#123456",
      });
      expect(
        names.find((a) => a.name === "builder")?.appearance,
      ).toBeUndefined();
    } finally {
      identity.mockImplementation(identityResult);
    }
  });

  test("repairs names of confirmed deleted projects and frees their slots", async () => {
    projectWasDeleted.mockImplementation(async (id) => id === project);
    identity.mockImplementation(async (owner, endpoint) => {
      if (endpoint.project_id === project) throw new Error("missing identity");
      return identityResult(owner, endpoint);
    });
    try {
      await store.repair(account);
      expect((await store.names(account)).map(({ name }) => name)).toEqual([
        "remote",
      ]);
      expect(
        projectWasDeleted.mock.calls.filter(([id]) => id === project),
      ).toHaveLength(1);
      identity.mockImplementation(identityResult);
      // Retirement is durable, not just a filtered directory response.
      expect((await store.names(account)).map(({ name }) => name)).toEqual([
        "remote",
      ]);
      await expect(
        store.name(account, { endpoint: remote, name: "builder" }, 2),
      ).resolves.toMatchObject({ name: "builder", endpoint: remote });
    } finally {
      projectWasDeleted.mockReset().mockResolvedValue(false);
      identity.mockImplementation(identityResult);
    }
  });

  test("repair stops watching agents of a project the account was removed from", async () => {
    const watch = jest.fn(async () => {});
    const watched = new PersonalAgentStore(
      db,
      identity,
      principal,
      async () => {},
      projectWasDeleted,
      principal,
      { watch },
    );
    identity.mockImplementation(async (owner, endpoint) => {
      if (endpoint.project_id === project)
        throw new Error("user must be a collaborator on project");
      if (endpoint.project_id === otherProject)
        throw new Error("owner temporarily unavailable");
      return identityResult(owner, endpoint);
    });
    try {
      await watched.repair(account);
      const unwatched = watch.mock.calls
        .filter(([, , watching]) => watching === false)
        .map(([, endpoint]) => endpoint.project_id);
      // Denied: unwatched. A transient failure keeps the watch.
      expect(new Set(unwatched)).toEqual(new Set([project]));
      expect((await watched.names(account)).every((a) => !a.available)).toBe(
        true,
      );
    } finally {
      identity.mockImplementation(identityResult);
    }
  });

  test("keeps names when deletion is unconfirmed or the evidence service fails", async () => {
    identity.mockRejectedValue(new Error("owner temporarily unavailable"));
    try {
      await store.repair(account);
      expect(await store.names(account)).toHaveLength(4);
      projectWasDeleted.mockRejectedValue(new Error("timeout"));
      await store.repair(account);
      expect(await store.names(account)).toHaveLength(4);
    } finally {
      projectWasDeleted.mockReset().mockResolvedValue(false);
      identity.mockImplementation(identityResult);
    }
  });

  test("retirement releases all aliases without reserving a deleted endpoint", async () => {
    await store.name(account, { endpoint: source, name: "renamed" });
    await expect(store.resolveName(account, "builder")).rejects.toThrow(
      "name_renamed:renamed",
    );
    await expect(
      store.name(account, { endpoint: peer, name: "builder" }),
    ).rejects.toThrow("name_reserved");
    await store.retire(account, { endpoint: source });
    await expect(store.resolveName(account, "builder")).rejects.toThrow(
      "name_not_found",
    );
    await expect(store.resolveName(account, "renamed")).rejects.toThrow(
      "name_not_found",
    );
    await expect(
      store.name(account, { endpoint: peer, name: "builder" }),
    ).resolves.toMatchObject({ endpoint: peer });
    await expect(
      store.name(account, { endpoint: remote, name: "renamed" }),
    ).resolves.toMatchObject({ endpoint: remote });
  });

  test("reclaims legacy retired names but preserves live rename redirects", async () => {
    await db.query(
      "UPDATE agent_personal_names SET retired_at=now() WHERE account_id=$1 AND agent_id=$2",
      [account, source.agent_id],
    );
    await store.name(account, { endpoint: peer, name: "reviewer-new" });
    await expect(
      store.name(account, { endpoint: remote, name: "builder" }),
    ).resolves.toMatchObject({ endpoint: remote });
    await expect(store.resolveName(account, "builder")).resolves.toMatchObject({
      endpoint: remote,
    });
    await expect(
      store.name(account, { endpoint: source, name: "reviewer" }),
    ).rejects.toThrow("name_reserved");
    await expect(store.resolveName(account, "reviewer")).rejects.toThrow(
      "name_renamed:reviewer-new",
    );
  });

  test("reusing a retired name does not transfer network membership", async () => {
    const network = await store.createNetwork(
      account,
      {
        request_id: randomUUID(),
        title: "Original endpoints",
        members: [
          { kind: "registered", endpoint: source },
          { kind: "registered", endpoint: peer },
        ],
      },
      8,
    );
    await store.retire(account, { endpoint: source });
    await store.name(account, { endpoint: secondPeer, name: "builder" });
    await expect(
      store.checkNetwork(
        account,
        network.agent_network_id,
        secondPeer,
        run_id,
        peer,
      ),
    ).rejects.toThrow("not_a_member");
    await expect(
      store.checkNetwork(
        account,
        network.agent_network_id,
        source,
        run_id,
        peer,
      ),
    ).rejects.toThrow("not_a_member");
    await expect(store.resolveName(account, "builder")).resolves.toMatchObject({
      endpoint: secondPeer,
    });
  });

  test("the member limit is the caller's, with no fixed ceiling of 64", async () => {
    const endpoints = Array.from({ length: 66 }, () => ({
      project_id: project,
      agent_id: randomUUID(),
    }));
    for (const [i, endpoint] of endpoints.entries())
      await store.name(account, { endpoint, name: `member-${i}` });
    const members = endpoints
      .slice(0, 65)
      .map((endpoint) => ({ kind: "registered" as const, endpoint }));

    await expect(
      store.createNetwork(
        account,
        { request_id: randomUUID(), title: "Too many", members },
        64,
      ),
    ).rejects.toThrow("agent_network_member_limit_reached:64");

    const network = await store.createNetwork(
      account,
      { request_id: randomUUID(), title: "Large", members },
      66,
    );
    expect(network.members).toHaveLength(65);

    const add = (memberLimit: number) =>
      store.updateNetwork(
        account,
        {
          request_id: randomUUID(),
          agent_network_id: network.agent_network_id,
          action: "add-member",
          member: { kind: "registered", endpoint: endpoints[65] },
        },
        memberLimit,
      );
    await expect(add(65)).rejects.toThrow(
      "agent_network_member_limit_reached:65",
    );
    const full = await add(66);
    expect(full.members.filter(({ removed_at }) => !removed_at)).toHaveLength(
      66,
    );
  });

  test("a network can be created empty, populated, and emptied again", async () => {
    const network = await store.createNetwork(
      account,
      { request_id: randomUUID(), title: "Solo tag", members: [] },
      8,
    );
    expect(network.members).toHaveLength(0);

    const member = { kind: "registered" as const, endpoint: source };
    const withMember = await store.updateNetwork(
      account,
      {
        request_id: randomUUID(),
        agent_network_id: network.agent_network_id,
        action: "add-member",
        member,
      },
      8,
    );
    expect(
      withMember.members.filter(({ removed_at }) => !removed_at),
    ).toHaveLength(1);

    const emptyAgain = await store.updateNetwork(
      account,
      {
        request_id: randomUUID(),
        agent_network_id: network.agent_network_id,
        action: "remove-member",
        member,
      },
      8,
    );
    expect(
      emptyAgain.members.filter(({ removed_at }) => !removed_at),
    ).toHaveLength(0);

    const rejoined = await store.updateNetwork(
      account,
      {
        request_id: randomUUID(),
        agent_network_id: network.agent_network_id,
        action: "add-member",
        member,
      },
      8,
    );
    expect(
      rejoined.members.filter(({ removed_at }) => !removed_at),
    ).toHaveLength(1);
  });

  test("one network authorizes every direction but no nonmember", async () => {
    const network = await store.createNetwork(
      account,
      {
        request_id: randomUUID(),
        title: "Review",
        members: [
          { kind: "registered", endpoint: source },
          { kind: "registered", endpoint: peer },
        ],
      },
      8,
    );
    await expect(
      store.checkNetwork(
        account,
        network.agent_network_id,
        source,
        run_id,
        peer,
      ),
    ).resolves.toMatchObject({
      delivery_mode: "queued",
      network_title: "Review",
    });
    await expect(
      store.checkNetwork(
        account,
        network.agent_network_id,
        peer,
        run_id,
        source,
      ),
    ).resolves.toMatchObject({ agent_network_id: network.agent_network_id });
    await expect(
      store.checkNetwork(
        account,
        network.agent_network_id,
        source,
        run_id,
        secondPeer,
      ),
    ).rejects.toThrow("not_a_member");
  });

  // A message runs only if the network generation it was admitted under is
  // unchanged. Adding a member or renaming retracts no authority, so they
  // keep the generation; otherwise adding agents one by one failed every
  // message still waiting to run with network_stale.
  test("adding a member or renaming keeps messages' authority; removing or pausing retracts it", async () => {
    const network = await store.createNetwork(
      account,
      {
        request_id: randomUUID(),
        title: "Stable authority",
        members: [
          { kind: "registered", endpoint: source },
          { kind: "registered", endpoint: peer },
        ],
      },
      8,
    );
    const admitted = await store.checkNetwork(
      account,
      network.agent_network_id,
      source,
      run_id,
      peer,
    );
    const update = (options: any) =>
      store.updateNetwork(
        account,
        {
          request_id: randomUUID(),
          agent_network_id: network.agent_network_id,
          ...options,
        },
        8,
        true,
      );
    const now = async () =>
      (
        await store.checkNetwork(
          account,
          network.agent_network_id,
          source,
          run_id,
          peer,
        )
      ).network_generation;

    const added = await update({
      action: "add-member",
      member: { kind: "registered", endpoint: secondPeer },
    });
    expect(added.generation).toBe(network.generation);
    const renamed = await update({ action: "set-title", title: "Renamed" });
    expect(renamed.generation).toBe(network.generation);
    expect(await now()).toBe(admitted.network_generation);

    const removed = await update({
      action: "remove-member",
      member: { kind: "registered", endpoint: secondPeer },
    });
    expect(removed.generation).not.toBe(network.generation);
    expect(await now()).not.toBe(admitted.network_generation);

    const paused = await update({ action: "pause" });
    expect(paused.generation).not.toBe(removed.generation);
  });

  test("retiring a named agent frees its slot without deleting network history", async () => {
    const network = await store.createNetwork(
      account,
      {
        request_id: randomUUID(),
        title: "Retirement history",
        members: [
          { kind: "registered", endpoint: source },
          { kind: "registered", endpoint: peer },
        ],
      },
      8,
    );

    await store.retire(account, { endpoint: source });

    await expect(store.names(account)).resolves.toHaveLength(3);
    const preserved = (await store.networks(account, 100)).networks.find(
      ({ agent_network_id }) => agent_network_id === network.agent_network_id,
    );
    expect(preserved).toBeDefined();
    expect(
      preserved?.members.find(
        ({ kind, member_id }) =>
          kind === "registered" && member_id === source.agent_id,
      ),
    ).toMatchObject({ available: false });
    await expect(
      store.checkNetwork(
        account,
        network.agent_network_id,
        source,
        run_id,
        peer,
      ),
    ).rejects.toThrow("not_a_member");

    await expect(
      store.name(account, { endpoint: source, name: "builder" }, 4),
    ).resolves.toMatchObject({ name: "builder" });
  });

  test("concurrent creation is idempotent and changed input cannot reuse its key", async () => {
    const request_id = randomUUID();
    const options = {
      request_id,
      title: "Concurrent review",
      members: [
        { kind: "registered" as const, endpoint: source },
        { kind: "registered" as const, endpoint: peer },
      ],
    };
    const [first, second] = await Promise.all([
      store.createNetwork(account, options, 8),
      store.createNetwork(account, options, 8),
    ]);
    expect(second.agent_network_id).toBe(first.agent_network_id);
    expect(
      +(
        await db.query(
          "SELECT count(*) AS count FROM agent_networks WHERE account_id=$1",
          [account],
        )
      ).rows[0].count,
    ).toBe(1);
    await expect(
      store.createNetwork(account, { ...options, title: "Changed" }, 8),
    ).rejects.toThrow("network_mutation_idempotency_conflict");
  });

  test("management endpoint routing never occurs inside a transaction", async () => {
    const transactionDepths: number[] = [];
    identity.mockImplementation(async (_account, endpoint) => {
      transactionDepths.push(db.transactionDepth);
      return identityResult(_account, endpoint);
    });
    const create = {
      request_id: randomUUID(),
      title: "Unlocked routing",
      members: [
        { kind: "registered" as const, endpoint: source },
        { kind: "registered" as const, endpoint: peer },
      ],
    };
    const network = await store.createNetwork(account, create, 8);
    await store.createNetwork(account, create, 8);
    const update = {
      request_id: randomUUID(),
      agent_network_id: network.agent_network_id,
      action: "add-member" as const,
      member: { kind: "registered" as const, endpoint: secondPeer },
    };
    await store.updateNetwork(account, update, 8);
    await store.updateNetwork(account, update, 8);

    expect(transactionDepths.length).toBeGreaterThan(0);
    expect(transactionDepths.every((depth) => depth === 0)).toBe(true);
  });

  test("add-member fails closed when remote validation races a mutation", async () => {
    const network = await store.createNetwork(
      account,
      {
        request_id: randomUUID(),
        title: "Management generation race",
        members: [
          { kind: "registered", endpoint: source },
          { kind: "registered", endpoint: peer },
        ],
      },
      8,
    );
    identity.mockImplementation(async (_account, endpoint) => {
      if (endpoint.agent_id === secondPeer.agent_id)
        await db.query(
          "UPDATE agent_networks SET generation=$2 WHERE agent_network_id=$1",
          [network.agent_network_id, randomUUID()],
        );
      return identityResult(_account, endpoint);
    });

    await expect(
      store.updateNetwork(
        account,
        {
          request_id: randomUUID(),
          agent_network_id: network.agent_network_id,
          action: "add-member",
          member: { kind: "registered", endpoint: secondPeer },
        },
        8,
      ),
    ).rejects.toThrow("network_stale");
    expect(
      +(
        await db.query(
          "SELECT count(*) AS count FROM agent_network_members WHERE agent_network_id=$1 AND member_id=$2 AND removed_at IS NULL",
          [network.agent_network_id, secondPeer.agent_id],
        )
      ).rows[0].count,
    ).toBe(0);
  });

  test("fresh auth tracks project-set expansion, not every added agent", async () => {
    const network = await store.createNetwork(
      account,
      {
        request_id: randomUUID(),
        title: "Project expansion",
        members: [
          { kind: "registered", endpoint: source },
          { kind: "registered", endpoint: peer },
        ],
      },
      8,
    );
    await expect(
      store.updateNetwork(
        account,
        {
          request_id: randomUUID(),
          agent_network_id: network.agent_network_id,
          action: "add-member",
          member: { kind: "registered", endpoint: secondPeer },
        },
        8,
      ),
    ).resolves.toMatchObject({ members: expect.any(Array) });
    await expect(
      store.updateNetwork(
        account,
        {
          request_id: randomUUID(),
          agent_network_id: network.agent_network_id,
          action: "add-member",
          member: { kind: "registered", endpoint: remote },
        },
        8,
      ),
    ).rejects.toThrow("fresh_auth_required");
    await expect(
      store.updateNetwork(
        account,
        {
          request_id: randomUUID(),
          agent_network_id: network.agent_network_id,
          action: "add-member",
          member: { kind: "registered", endpoint: remote },
        },
        8,
        true,
      ),
    ).resolves.toMatchObject({ members: expect.any(Array) });
  });

  test("an external installation can join only its exact approved network", async () => {
    const network = await store.createNetwork(
      account,
      {
        request_id: randomUUID(),
        title: "External review",
        members: [
          { kind: "registered", endpoint: source },
          { kind: "registered", endpoint: peer },
        ],
      },
      8,
    );
    const agent_id = randomUUID();
    const installation_id = randomUUID();
    await db.query(
      "INSERT INTO agent_external_identities(agent_id,account_id,label) VALUES($1,$2,$3)",
      [agent_id, account, "External reviewer"],
    );
    await db.query(
      `INSERT INTO agent_external_installations
       (installation_id,account_id,agent_id,label,secret_hash,state,generation,approval,agent_network_id,expires_at)
       VALUES($1,$2,$3,$4,$5,'active',0,'[]'::jsonb,$6,now()+interval '1 hour')`,
      [
        installation_id,
        account,
        agent_id,
        "External reviewer",
        "0".repeat(64),
        randomUUID(),
      ],
    );
    await expect(
      store.updateNetwork(
        account,
        {
          request_id: randomUUID(),
          agent_network_id: network.agent_network_id,
          action: "add-member",
          member: { kind: "external", agent_id, installation_id },
        },
        8,
      ),
    ).rejects.toThrow("external_identity_unavailable");
  });

  test("a peer's status reaches discovery and the name book, nothing more", async () => {
    await store.createNetwork(
      account,
      {
        request_id: randomUUID(),
        title: "Status",
        members: [
          { kind: "registered", endpoint: source },
          { kind: "registered", endpoint: peer },
        ],
      },
      8,
    );
    const status = {
      version: 1 as const,
      running: 0,
      queued: 0,
      unavailable: { reason: "limit" as const, until: Date.now() + 60_000 },
      at: Date.now(),
    };
    await store.applyIdentityChange(account, peer, {
      path: "/home/user/test.chat",
      thread_id: peer.agent_id,
      available: true,
      status: { ...status, credential: "Max A" } as any,
    });
    const found = await store.discover(account, source, run_id);
    expect(
      found.peers.find(({ member }) => member.member_id === peer.agent_id)
        ?.member,
    ).toMatchObject({ name: "reviewer", status });
    expect(JSON.stringify(found)).not.toMatch(/Max A/);
    const named = (await store.names(account)).find(
      (agent) => agent.endpoint.agent_id === peer.agent_id,
    );
    expect(named?.status).toEqual(status);
    // Pushes may arrive out of order: an older status never replaces a
    // newer one, though the rest of the snapshot still applies.
    const statusOf = async () =>
      (await store.names(account)).find(
        (agent) => agent.endpoint.agent_id === peer.agent_id,
      )?.status;
    await store.applyIdentityChange(account, peer, {
      path: "/home/user/test.chat",
      thread_id: peer.agent_id,
      available: true,
      status: { version: 1, running: 1, queued: 0, at: status.at - 1_000 },
    });
    expect(await statusOf()).toEqual(status);
    await store.applyIdentityChange(account, peer, {
      path: "/home/user/test.chat",
      thread_id: peer.agent_id,
      available: true,
    });
    expect(await statusOf()).toEqual(status);
    const newer = {
      version: 1 as const,
      running: 1,
      queued: 0,
      at: status.at + 1,
    };
    await store.applyIdentityChange(account, peer, {
      path: "/home/user/test.chat",
      thread_id: peer.agent_id,
      available: true,
      status: newer,
    });
    expect(await statusOf()).toEqual(newer);
    // An agent without a status says nothing.
    expect(
      found.peers.find(
        ({ member }) => member.member_id === secondPeer.agent_id,
      ),
    ).toBeUndefined();
  });

  test("discovery excludes removed peers and an approved re-add revives the member", async () => {
    const member = { kind: "registered" as const, endpoint: peer };
    const network = await store.createNetwork(
      account,
      {
        request_id: randomUUID(),
        title: "Rejoin",
        members: [
          { kind: "registered", endpoint: source },
          { kind: "registered", endpoint: secondPeer },
          member,
        ],
      },
      8,
    );
    await store.updateNetwork(
      account,
      {
        request_id: randomUUID(),
        agent_network_id: network.agent_network_id,
        action: "remove-member",
        member,
      },
      8,
    );
    const found = await store.discover(account, source, run_id);
    expect(found.peers.map(({ member }) => member.member_id)).toEqual([
      secondPeer.agent_id,
    ]);
    // The asker learns its own network membership, not as a peer.
    expect(found.self?.networks.map(({ title }) => title)).toContain("Rejoin");
    await store.updateNetwork(
      account,
      {
        request_id: randomUUID(),
        agent_network_id: network.agent_network_id,
        action: "add-member",
        member,
      },
      8,
    );
    const rejoined = (await store.discover(account, source, run_id)).peers;
    expect(rejoined).toHaveLength(2);
    // Every endpoint in this suite shares one project.
    expect(rejoined.map(({ same_project }) => same_project)).toEqual([
      true,
      true,
    ]);
    await expect(
      store.checkNetwork(
        account,
        network.agent_network_id,
        source,
        run_id,
        peer,
      ),
    ).resolves.toMatchObject({ agent_network_id: network.agent_network_id });
  });

  test("external discovery is installation-scoped and new-network proposals reject external members", async () => {
    const agent_id = randomUUID();
    await db.query(
      "INSERT INTO agent_external_identities(agent_id,account_id,label) VALUES($1,$2,$3)",
      [agent_id, account, "External"],
    );
    const installations: string[] = [];
    for (const endpoint of [peer, secondPeer]) {
      const network = await store.createNetwork(
        account,
        {
          request_id: randomUUID(),
          title: endpoint.agent_id,
          members: [
            { kind: "registered", endpoint: source },
            { kind: "registered", endpoint },
          ],
        },
        8,
      );
      const installation_id = randomUUID();
      installations.push(installation_id);
      await db.query(
        `INSERT INTO agent_external_installations
        (installation_id,account_id,agent_id,label,secret_hash,state,generation,approval,agent_network_id,expires_at)
        VALUES($1,$2,$3,'External',$4,'active',0,'[]'::jsonb,$5,now()+interval '1 hour')`,
        [
          installation_id,
          account,
          agent_id,
          "0".repeat(64),
          network.agent_network_id,
        ],
      );
      await store.updateNetwork(
        account,
        {
          request_id: randomUUID(),
          agent_network_id: network.agent_network_id,
          action: "add-member",
          member: { kind: "external", agent_id, installation_id },
        },
        8,
        true,
      );
    }
    const external = {
      kind: "external" as const,
      account_id: account,
      agent_id,
      installation_id: installations[0],
    };
    const found = await store.discover(account, external);
    expect(found.peers.every((peer) => peer.same_project === undefined)).toBe(
      true,
    );
    expect(found.peers.map(({ member }) => member.member_id).sort()).toEqual(
      [source.agent_id, peer.agent_id].sort(),
    );
    await expect(
      store.proposeNetwork(
        account,
        source,
        run_id,
        {
          proposal_id: randomUUID(),
          title: "Impossible",
          members: [
            { kind: "registered", endpoint: source },
            { kind: "external", agent_id, installation_id: installations[0] },
          ],
        },
        8,
      ),
    ).rejects.toThrow("external_members_require_existing_network_enrollment");
    expect(await store.proposals(account)).toEqual([]);
    await db.query(
      "UPDATE agent_external_installations SET state='revoked' WHERE installation_id=$1",
      [installations[0]],
    );
    await expect(store.discover(account, external)).rejects.toThrow(
      "agent_unavailable",
    );
  });

  test("mutation rate limits expansion but never blocks restrictive closure", async () => {
    const network = await store.createNetwork(
      account,
      {
        request_id: randomUUID(),
        title: "Rate limit",
        members: [
          { kind: "registered", endpoint: source },
          { kind: "registered", endpoint: peer },
        ],
      },
      8,
    );
    await db.query(
      `INSERT INTO agent_network_mutations
       (account_id,request_id,binding_hash,agent_network_id)
       SELECT $1,md5(i::text)::uuid,'rate-fixture',$2
       FROM generate_series(1,999) AS i`,
      [account, network.agent_network_id],
    );
    await expect(
      store.updateNetwork(
        account,
        {
          request_id: randomUUID(),
          agent_network_id: network.agent_network_id,
          action: "add-member",
          member: { kind: "registered", endpoint: secondPeer },
        },
        8,
      ),
    ).rejects.toThrow("agent_network_mutation_rate_limited");
    await expect(
      store.updateNetwork(
        account,
        {
          request_id: randomUUID(),
          agent_network_id: network.agent_network_id,
          action: "close",
        },
        8,
      ),
    ).resolves.toMatchObject({ state: "closed" });
  });

  test("pause and account revoke block both directions", async () => {
    const network = await store.createNetwork(
      account,
      {
        request_id: randomUUID(),
        title: "Pause and revoke",
        members: [
          { kind: "registered", endpoint: source },
          { kind: "registered", endpoint: peer },
        ],
      },
      8,
    );
    await store.updateNetwork(
      account,
      {
        request_id: randomUUID(),
        agent_network_id: network.agent_network_id,
        action: "pause",
      },
      8,
    );
    await expect(
      store.checkNetwork(
        account,
        network.agent_network_id,
        source,
        run_id,
        peer,
      ),
    ).rejects.toThrow("network_paused");
    await store.setControls(account, { action: "revoke_all" });
    expect((await store.networks(account)).active_count).toBe(0);
  });

  test("agent proposals are inert, bounded, and human-resolved", async () => {
    const proposal = await store.proposeNetwork(
      account,
      source,
      run_id,
      {
        proposal_id: randomUUID(),
        title: "Proposed review",
        members: [
          { kind: "registered", endpoint: source },
          { kind: "registered", endpoint: peer },
        ],
        reason: "Need an independent review",
      },
      8,
    );
    expect(proposal.state).toBe("pending");
    expect(proposal.members).toHaveLength(2);
    expect((await store.networks(account)).networks).toHaveLength(0);
    await expect(
      store.proposeNetwork(
        account,
        source,
        run_id,
        {
          ...proposal,
          proposal_id: proposal.proposal_id,
          members: [
            { kind: "registered", endpoint: source },
            { kind: "registered", endpoint: secondPeer },
          ],
        },
        8,
      ),
    ).rejects.toThrow("proposal_idempotency_conflict");
    await expect(
      store.finishProposal(account, proposal.proposal_id, "rejected"),
    ).resolves.toMatchObject({ state: "rejected" });
  });

  test("broadcast parent idempotency binds body and target order", async () => {
    const network = await store.createNetwork(
      account,
      {
        request_id: randomUUID(),
        title: "Broadcast review",
        members: [
          { kind: "registered", endpoint: source },
          { kind: "registered", endpoint: peer },
          { kind: "registered", endpoint: secondPeer },
        ],
      },
      8,
    );
    const broadcast: AgentRpcBroadcast = {
      version: 3,
      action: "broadcast",
      broadcast_id: randomUUID(),
      agent_network_id: network.agent_network_id,
      targets: [peer, secondPeer],
      body: "Review",
    };
    identity.mockClear();
    principal.mockClear();
    await expect(
      store.beginBroadcast(account, source, run_id, broadcast),
    ).resolves.toMatchObject({ claimed: true });
    expect(principal).toHaveBeenCalledTimes(1);
    expect(identity).toHaveBeenCalledTimes(3);
    await expect(
      store.beginBroadcast(account, source, run_id, broadcast),
    ).resolves.toMatchObject({ claimed: false });
    await expect(
      store.beginBroadcast(account, source, run_id, {
        ...broadcast,
        body: "Changed",
      }),
    ).rejects.toThrow("broadcast_idempotency_conflict");
  });

  test("broadcast generation changes during endpoint checks fail closed", async () => {
    const network = await store.createNetwork(
      account,
      {
        request_id: randomUUID(),
        title: "Generation race",
        members: [
          { kind: "registered", endpoint: source },
          { kind: "registered", endpoint: peer },
          { kind: "registered", endpoint: secondPeer },
        ],
      },
      8,
    );
    let changed = false;
    identity.mockImplementation(async (_account, endpoint) => {
      if (!changed && endpoint.agent_id === peer.agent_id) {
        changed = true;
        await db.query(
          "UPDATE agent_networks SET generation=$2 WHERE agent_network_id=$1",
          [network.agent_network_id, randomUUID()],
        );
      }
      return {
        ...endpoint,
        path: "/home/user/test.chat",
        thread_id: endpoint.agent_id,
        created_by: account,
      } as AgentIdentity;
    });
    await expect(
      store.beginBroadcast(account, source, run_id, {
        version: 3,
        action: "broadcast",
        broadcast_id: randomUUID(),
        agent_network_id: network.agent_network_id,
        targets: [peer, secondPeer],
        body: "Review",
      }),
    ).rejects.toThrow("network_stale");
    expect(
      +(
        await db.query(
          "SELECT count(*) AS count FROM agent_network_broadcasts WHERE agent_network_id=$1",
          [network.agent_network_id],
        )
      ).rows[0].count,
    ).toBe(0);
  });
});
