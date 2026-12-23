/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Which server the messages of an LRO go to. The routing code is real; made up
// are the database (its answer can be delayed) and the connections. A made-up
// stream does what a real one does: several steps, each of which asks its
// client for the route again, and no answer if they reach different servers.

import { EventEmitter } from "events";

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const HOST_ID = "22222222-2222-4222-8222-222222222222";
const ACCOUNT_ID = "33333333-3333-4333-8333-333333333333";
const BAY = "https://bay.example";
const HOST = "https://host.example";
const STEPS = 4;

let queryMock: jest.Mock;
let feedMock: jest.Mock;
let defaultClient: any;
let attempts: number;
let delivered: { server: string; type: string }[];
let onStep: ((step: number) => void) | undefined;
let hold: Promise<void> | undefined;

const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

async function turns(n: number) {
  for (let i = 0; i < n; i++) await turn();
}

class FakeClient extends EventEmitter {
  conn: any = Object.assign(new EventEmitter(), { io: new EventEmitter() });
  closed = false;
  private route?: (subject: string) => any;

  constructor(private address: string) {
    super();
  }

  setRouteSubject = (route) => {
    this.route = route;
  };

  close = () => {
    this.closed = true;
    this.emit("closed");
  };

  // as resolveClient in @cocalc/conat/core/client
  private serverFor = (subject: string): string => {
    const routed = this.route?.(subject);
    return routed?.client?.address ?? routed?.address ?? this.address;
  };

  sync = {
    astream: ({ project_id, account_id }: any) => ({
      publish: async (event: any) => {
        attempts += 1;
        await hold;
        const scope = project_id
          ? `project-${project_id}`
          : `account-${account_id}`;
        const servers = new Set<string>();
        for (let step = 1; step <= STEPS; step++) {
          if (this.closed) throw new Error("closed");
          servers.add(this.serverFor(`persist.${scope}.step`));
          onStep?.(step);
          await turn();
        }
        if (servers.size !== 1) throw new Error("timeout");
        delivered.push({ server: [...servers][0], type: event.type });
      },
      close: () => {},
    }),
  };
}

jest.mock("@cocalc/backend/logger", () => {
  const getLogger = () => ({
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  });
  return { __esModule: true, default: getLogger, getLogger };
});

jest.mock("@cocalc/backend/data", () => ({
  conatPassword: "hub-password",
  conatServer: "https://bay.example",
  getProjectHostAuthTokenPrivateKey: () => "private-key",
}));

jest.mock("@cocalc/backend/project-host-target", () => ({
  projectHostAgentFor: () => undefined,
  safeProjectHostUrl: (url: string) => url,
  safeTunnelPort: (port: number) => port,
}));

jest.mock("@cocalc/backend/conat", () => ({
  __esModule: true,
  conat: () => defaultClient,
}));

jest.mock("@cocalc/conat/core/client", () => ({
  connect: ({ address }) => new FakeClient(address),
}));

jest.mock("@cocalc/database/pool", () => ({
  __esModule: true,
  default: () => ({ query: (...args: any[]) => queryMock(...args) }),
}));

jest.mock("@cocalc/database/settings/server-settings", () => ({
  getServerSettings: async () => ({}),
}));

jest.mock("@cocalc/server/bay-config", () => ({
  getConfiguredBayId: () => "bay-0",
}));

jest.mock("@cocalc/server/inter-bay/bridge", () => ({
  getInterBayBridge: () => ({}),
}));

jest.mock("@cocalc/server/inter-bay/directory", () => ({
  resolveHostBayAcrossCluster: async () => null,
  resolveProjectBayAcrossCluster: async () => null,
}));

jest.mock("@cocalc/server/account/feed", () => ({
  publishAccountFeedEventBestEffort: (...args: any[]) => feedMock(...args),
}));

const ON_HOST = {
  host_id: HOST_ID,
  resolved_host_id: HOST_ID,
  project_owning_bay_id: "bay-0",
  host_bay_id: "bay-0",
  public_url: HOST,
  internal_url: HOST,
  metadata: {},
};

// How the database answers when asked for the route of a project.
function projectRoute(answer: () => Promise<any[]>) {
  queryMock = jest.fn(async (sql: string) => ({
    rows: sql.includes("FROM projects") ? await answer() : [],
  }));
}

const SUMMARY: any = {
  op_id: "op-1",
  kind: "project-backup",
  scope_type: "project",
  scope_id: PROJECT_ID,
  status: "queued",
  created_by: ACCOUNT_ID,
};

// Send one message of the given type.
async function publish(type: string, scope: any = {}): Promise<void> {
  const { publishLroEvent, publishLroSummary } = await import("./stream");
  const where = { scope_type: "project", scope_id: PROJECT_ID, ...scope };
  if (type === "summary") {
    await publishLroSummary({ ...where, summary: { ...SUMMARY, ...where } });
  } else {
    await publishLroEvent({
      ...where,
      op_id: "op-1",
      event: { type: "progress", ts: 1, phase: "queued", message: "queued" },
    });
  }
}

describe.each(["summary", "progress"])("a %s message", (type) => {
  beforeEach(async () => {
    jest.resetModules();
    attempts = 0;
    delivered = [];
    onStep = undefined;
    hold = undefined;
    feedMock = jest.fn(async () => undefined);
    projectRoute(async () => [ON_HOST]);
    const { conatWithProjectRouting } =
      await import("@cocalc/server/conat/route-client");
    defaultClient = conatWithProjectRouting();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  // 1 to 3 turns: the route arrives between two steps of the handshake.
  // 50 turns: the route arrives after the whole message was sent.
  it.each([1, 2, 3, 50])(
    "goes to the project's host when the route lookup takes %i turns",
    async (n) => {
      projectRoute(async () => {
        await turns(n);
        return [ON_HOST];
      });
      await publish(type);
      expect(delivered).toEqual([{ server: HOST, type }]);
      expect(attempts).toBe(1);
    },
  );

  it("keeps its connection when the route goes away in the middle", async () => {
    const { notifyProjectHostUpdate } =
      await import("@cocalc/server/conat/route-project");
    await publish(type);
    delivered = [];
    onStep = (step) => {
      if (step === 2) {
        projectRoute(async () => [{ ...ON_HOST, resolved_host_id: null }]);
        void notifyProjectHostUpdate({ project_id: PROJECT_ID });
      }
    };
    await publish(type);
    expect(delivered).toEqual([{ server: HOST, type }]);
  });

  it.each([
    ["has no host", [{ ...ON_HOST, host_id: null, resolved_host_id: null }]],
    ["is on a host that is off", [{ ...ON_HOST, resolved_host_id: null }]],
    ["is on a host of another bay", [{ ...ON_HOST, host_bay_id: "bay-1" }]],
    ["is not known on this bay", []],
  ])("goes to the bay at once when the project %s", async (_, rows) => {
    projectRoute(async () => rows);
    const start = Date.now();
    await publish(type);
    // far below the lookup limit
    expect(Date.now() - start).toBeLessThan(2_000);
    expect(delivered).toEqual([{ server: BAY, type }]);
    expect(attempts).toBe(1);
  });

  it("goes to the bay, once, when the lookup fails", async () => {
    projectRoute(async () => {
      throw new Error("database error");
    });
    await publish(type);
    expect(delivered).toEqual([{ server: BAY, type }]);
    expect(attempts).toBe(1);
  });

  it("goes to the bay, once, when the lookup does not end", async () => {
    jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick"] });
    projectRoute(() => new Promise(() => {}));
    const { PROJECT_ROUTE_LOOKUP_TIMEOUT_MS } = await import("./route");
    const sent = publish(type);
    await turns(20);
    await jest.advanceTimersByTimeAsync(PROJECT_ROUTE_LOOKUP_TIMEOUT_MS - 1);
    await turns(20);
    expect(attempts).toBe(0);
    await jest.advanceTimersByTimeAsync(1);
    await sent;
    expect(delivered).toEqual([{ server: BAY, type }]);
    expect(attempts).toBe(1);
  });

  // The default client is used then, so this one message can still be lost,
  // but it is not sent a second time, and the next one is fine.
  it("is not sent twice when the route arrives after the limit", async () => {
    jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick"] });
    let answer!: (rows: any[]) => void;
    projectRoute(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    const { PROJECT_ROUTE_LOOKUP_TIMEOUT_MS } = await import("./route");
    onStep = (step) => {
      if (step === 2) answer([ON_HOST]);
    };
    const sent = publish(type).then(
      () => undefined,
      (err) => err,
    );
    await turns(20);
    await jest.advanceTimersByTimeAsync(PROJECT_ROUTE_LOOKUP_TIMEOUT_MS);
    expect(`${await sent}`).toContain("timeout");
    expect(attempts).toBe(1);

    onStep = undefined;
    await publish(type);
    expect(delivered).toEqual([{ server: HOST, type }]);
    expect(attempts).toBe(2);
  });

  it("reports a client closed in the middle and is not sent again", async () => {
    const { getExplicitProjectRoutedClient } =
      await import("@cocalc/server/conat/route-client");
    const client = await getExplicitProjectRoutedClient({
      project_id: PROJECT_ID,
    });
    onStep = (step) => {
      if (step === 2) client.close();
    };
    await expect(publish(type)).rejects.toThrow("closed");
    expect(attempts).toBe(1);
    expect(delivered).toEqual([]);

    onStep = undefined;
    await publish(type);
    expect(delivered).toEqual([{ server: HOST, type }]);
  });

  it("looks up no route for an account's operation", async () => {
    await publish(type, { scope_type: "account", scope_id: ACCOUNT_ID });
    expect(delivered).toEqual([{ server: BAY, type }]);
    expect(
      queryMock.mock.calls.filter(([sql]) => sql.includes("FROM projects")),
    ).toEqual([]);
  });

  if (type === "summary") {
    it("is sent to the account feed once, before a slow stream fails", async () => {
      let feed: string | undefined;
      feedMock = jest.fn(async ({ event }) => {
        feed = event.summary.status;
      });
      // the first message is held at its first step, then fails
      let fail!: () => void;
      const held = new Promise<void>((_, reject) => {
        fail = () => reject(new Error("timeout"));
      });
      hold = held;
      const queued = publish(type).then(
        () => undefined,
        (err) => err,
      );
      await turns(20);
      expect(attempts).toBe(1);
      hold = undefined;
      await publish(type, { status: "succeeded" });
      expect(feed).toBe("succeeded");

      fail();
      expect(`${await queued}`).toContain("timeout");
      await turns(5);
      expect(feed).toBe("succeeded");
      expect(
        feedMock.mock.calls.map(([{ account_id, event }]) => [
          account_id,
          event.type,
          event.summary.status,
        ]),
      ).toEqual([
        [ACCOUNT_ID, "lro.summary", "queued"],
        [ACCOUNT_ID, "lro.summary", "succeeded"],
      ]);
    });

    it("is sent once to an account that is both scope and creator", async () => {
      await publish(type, { scope_type: "account", scope_id: ACCOUNT_ID });
      expect(feedMock).toHaveBeenCalledTimes(1);
    });
  }
});
