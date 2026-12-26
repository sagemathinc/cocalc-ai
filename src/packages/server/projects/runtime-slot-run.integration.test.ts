/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import getPool, { initEphemeralDatabase } from "@cocalc/database/pool";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import { uuid } from "@cocalc/util/misc";

const releaseRuntimeSlotOfEndedRunMock = jest.fn();
let statusService: any;
let mockSlotLimit: number | undefined;

jest.mock("@cocalc/backend/conat", () => ({
  conat: jest.fn(async () => ({})),
}));

jest.mock("@cocalc/conat/project-host/api", () => ({
  createHostStatusService: jest.fn(async ({ impl }) => impl),
}));

jest.mock("@cocalc/server/account/project-feed", () => ({
  publishProjectAccountFeedEventsBestEffort: jest.fn(async () => undefined),
}));

jest.mock("@cocalc/database/postgres/central-log", () => ({
  __esModule: true,
  default: jest.fn(async () => undefined),
}));

jest.mock("@cocalc/server/bay-directory", () => ({
  ...jest.requireActual("@cocalc/server/bay-directory"),
  resolveAccountHomeBay: jest.fn(async () => ({
    home_bay_id: jest
      .requireActual("@cocalc/server/bay-config")
      .getConfiguredBayId(),
  })),
}));

jest.mock("@cocalc/server/membership/resolve", () => ({
  __esModule: true,
  resolveMembershipForAccount: jest.fn(async () => ({
    class: "member",
    source: "subscription",
    entitlements: {
      usage_limits: { max_sponsored_running_projects: mockSlotLimit },
    },
  })),
}));

// The real function, and the promise of each call, which the report of the
// host doesn't wait for.
jest.mock("./runtime-slot-run", () => {
  const actual = jest.requireActual("./runtime-slot-run");
  return {
    ...actual,
    releaseRuntimeSlotOfEndedRun: (opts: any) =>
      releaseRuntimeSlotOfEndedRunMock(opts),
  };
});

const HOUR = 60 * 60_000;

describe("the runtime slot of a run that ends by itself", () => {
  let host_id: string;
  let project_id: string;
  let sponsor_account_id: string;
  let slots: typeof import("./runtime-slots");
  let run: typeof import("./runtime-slot-run");

  beforeAll(async () => {
    await initEphemeralDatabase({});
    slots = await import("./runtime-slots");
    run = await import("./runtime-slot-run");
    const { initHostStatusService } =
      await import("@cocalc/server/conat/host-status");
    statusService = await initHostStatusService();
  }, 120_000);

  afterAll(async () => {
    await getPool().end();
  });

  beforeEach(async () => {
    mockSlotLimit = undefined;
    releaseRuntimeSlotOfEndedRunMock.mockReset();
    releaseRuntimeSlotOfEndedRunMock.mockImplementation(
      jest.requireActual("./runtime-slot-run").releaseRuntimeSlotOfEndedRun,
    );
    host_id = uuid();
    project_id = uuid();
    sponsor_account_id = uuid();
    await getPool().query(
      "INSERT INTO accounts (account_id, created) VALUES ($1, NOW())",
      [sponsor_account_id],
    );
    await getPool().query(
      `INSERT INTO project_hosts (id, name, bay_id, created, updated)
       VALUES ($1, 'slot host', $2, NOW(), NOW())`,
      [host_id, getConfiguredBayId()],
    );
    await getPool().query(
      `INSERT INTO projects (project_id, title, host_id, owning_bay_id, users)
       VALUES ($1, 'slot', $2, $3, $4)`,
      [
        project_id,
        host_id,
        getConfiguredBayId(),
        { [sponsor_account_id]: { group: "owner" } },
      ],
    );
  });

  async function setState(state: Record<string, unknown>) {
    await getPool().query("UPDATE projects SET state=$2 WHERE project_id=$1", [
      project_id,
      state,
    ]);
  }

  // What the hub writes when a host has started the project.
  async function hostStarted(runtime_generation: number) {
    await setState({
      state: "running",
      runtime_generation,
      time: new Date(Date.now() - 1000).toISOString(),
    });
  }

  async function reserve() {
    await slots.reserveProjectRuntimeSlotLocal({
      sponsor_account_id,
      project_id,
      owning_bay_id: getConfiguredBayId(),
      host_id,
      reason: "project-start",
    });
  }

  async function start(runtime_generation: number) {
    await reserve();
    await hostStarted(runtime_generation);
    await markRunning();
  }

  async function markRunning(metadata?: Record<string, unknown>) {
    return await run.markProjectRuntimeSlotRunning({
      sponsor_account_id,
      project_id,
      host_id,
      ttl_ms: HOUR,
      metadata,
    });
  }

  async function report(state: Record<string, unknown>, from = host_id) {
    const result = await statusService.reportProjectState({
      host_id: from,
      project_id,
      state: { time: new Date(), ...state },
    });
    await Promise.all(
      releaseRuntimeSlotOfEndedRunMock.mock.results.map(({ value }) => value),
    );
    return result;
  }

  const ENDED = { state: "opened", runtime_exit_reason: "container_missing" };

  async function slot() {
    const { rows } = await getPool().query(
      `SELECT state, metadata, expires_at <= NOW() AS over
         FROM project_runtime_slots
        WHERE sponsor_account_id=$1 AND project_id=$2`,
      [sponsor_account_id, project_id],
    );
    return rows[0];
  }

  it("is given back when the host reports the end", async () => {
    await start(3);
    expect(await slot()).toMatchObject({
      state: "running",
      metadata: { runtime_generation: 3 },
      over: false,
    });
    await report(ENDED);
    expect(releaseRuntimeSlotOfEndedRunMock).toHaveBeenCalledWith({
      project_id,
      runtime_generation: 3,
    });
    expect(await slot()).toMatchObject({ state: "released", over: true });
    expect(
      await slots.listProjectRuntimeSlotsLocal({ sponsor_account_id }),
    ).toEqual([]);
  });

  it("is kept if a new start has finished before the call arrives", async () => {
    await start(3);
    let arrive: () => Promise<void> = async () => {
      throw Error("the report made no call");
    };
    releaseRuntimeSlotOfEndedRunMock.mockImplementationOnce(async (opts) => {
      arrive = async () =>
        await jest
          .requireActual("./runtime-slot-run")
          .releaseRuntimeSlotOfEndedRun(opts);
    });
    await report(ENDED);
    await start(4);
    await arrive();
    expect(await slot()).toMatchObject({
      state: "running",
      metadata: { runtime_generation: 4 },
      over: false,
    });
    // the control: the same call for the run the slot is for
    await run.releaseRuntimeSlotOfEndedRun({
      project_id,
      runtime_generation: 4,
    });
    expect((await slot()).state).toBe("released");
  });

  it("is kept while a new start is under way", async () => {
    await start(3);
    await reserve();
    expect(await slot()).toMatchObject({ state: "starting", over: false });
    await report(ENDED);
    expect(releaseRuntimeSlotOfEndedRunMock).toHaveBeenCalledTimes(1);
    expect(await slot()).toMatchObject({ state: "starting", over: false });
  });

  it.each([
    ["another reason", { state: "opened", runtime_exit_reason: "user_stop" }],
    ["no reason", { state: "opened" }],
    ["another state", { ...ENDED, state: "running" }],
    ["an older report", { ...ENDED, time: new Date(Date.now() - HOUR) }],
  ])("is kept after %s", async (_name, state) => {
    await start(3);
    await report(state);
    expect(releaseRuntimeSlotOfEndedRunMock).not.toHaveBeenCalled();
    expect((await slot()).state).toBe("running");
  });

  it("is kept after a report from another host", async () => {
    await start(3);
    expect(await report(ENDED, uuid())).toEqual({ action: "delete" });
    expect(releaseRuntimeSlotOfEndedRunMock).not.toHaveBeenCalled();
    expect((await slot()).state).toBe("running");
  });

  it("is kept if the slot doesn't say which run it is for", async () => {
    await start(3);
    await slots.heartbeatProjectRuntimeSlotLocal({
      sponsor_account_id,
      project_id,
      ttl_ms: HOUR,
    });
    expect((await slot()).metadata).not.toHaveProperty("runtime_generation");
    await report(ENDED);
    expect(releaseRuntimeSlotOfEndedRunMock).toHaveBeenCalledTimes(1);
    expect((await slot()).state).toBe("running");
  });

  it("does not fail the host's report when the slot can't be given back", async () => {
    await start(3);
    // no owner: nobody to look up
    await getPool().query(
      "UPDATE projects SET users='{}'::jsonb WHERE project_id=$1",
      [project_id],
    );
    await expect(report(ENDED)).resolves.toBeUndefined();
    const { rows } = await getPool().query(
      "SELECT state->>'state' AS state FROM projects WHERE project_id=$1",
      [project_id],
    );
    expect(rows[0].state).toBe("opened");
  });

  it("is given back if the run ended while its start was being finished", async () => {
    await reserve();
    await setState({
      ...ENDED,
      runtime_generation: 3,
      time: new Date().toISOString(),
    });
    await markRunning();
    expect((await slot()).state).toBe("released");
  });

  it("is kept if the run ended and another start is under way", async () => {
    await reserve();
    await setState({
      state: "starting",
      runtime_generation: 3,
      time: new Date().toISOString(),
    });
    await markRunning();
    const kept = await slot();
    expect(kept.state).toBe("running");
    expect(kept.metadata).not.toHaveProperty("runtime_generation");
  });

  it("says running and which run in one update, and leaves the other keys", async () => {
    await reserve();
    await hostStarted(5);
    const seen: any[] = [];
    const query = getPool().query.bind(getPool());
    const spy = jest
      .spyOn(getPool(), "query")
      .mockImplementation(async (...args: any[]) => {
        const result = await (query as any)(...args);
        if (/UPDATE project_runtime_slots/.test(`${args[0]}`)) {
          const { rows } = await query(
            `SELECT state, metadata FROM project_runtime_slots
              WHERE sponsor_account_id=$1 AND project_id=$2`,
            [sponsor_account_id, project_id],
          );
          seen.push(rows[0]);
        }
        return result;
      });
    try {
      await markRunning({ restarted_by: "a test" });
    } finally {
      spy.mockRestore();
    }
    expect(seen).toEqual([
      {
        state: "running",
        metadata: { restarted_by: "a test", runtime_generation: 5 },
      },
    ]);
    // without metadata of its own the update leaves what is there
    await hostStarted(6);
    await markRunning();
    expect((await slot()).metadata).toEqual({
      restarted_by: "a test",
      runtime_generation: 6,
    });
  });

  it("loses the run as soon as a new start takes the slot", async () => {
    await start(5);
    await reserve();
    expect(await slot()).toMatchObject({ state: "starting" });
    expect((await slot()).metadata).not.toHaveProperty("runtime_generation");

    await hostStarted(6);
    await markRunning();
    await slots.heartbeatProjectRuntimeSlotLocal({
      sponsor_account_id,
      project_id,
      state: "starting",
      runtime_generation: 6,
      ttl_ms: HOUR,
    });
    expect((await slot()).metadata).not.toHaveProperty("runtime_generation");
  });

  it("keeps the run through the regular heartbeat, which never sets it", async () => {
    const heartbeat = async (state: "running" | "starting") =>
      await slots.heartbeatProjectRuntimeSlotsBatchLocal({
        slots: [
          {
            sponsor_account_id,
            project_id,
            owning_bay_id: getConfiguredBayId(),
            host_id,
            state,
            metadata: { heartbeated_by: "owning-bay", runtime_generation: 1 },
          },
        ],
        ttl_ms: HOUR,
      });
    await start(7);
    await heartbeat("running");
    expect(await slot()).toMatchObject({ state: "running" });
    expect((await slot()).metadata).toEqual({
      heartbeated_by: "owning-bay",
      runtime_generation: 7,
    });

    // read before a new start took the slot, written after it
    await reserve();
    await heartbeat("running");
    expect((await slot()).metadata).toEqual({ heartbeated_by: "owning-bay" });

    await hostStarted(8);
    await markRunning();
    await heartbeat("starting");
    expect((await slot()).metadata).toEqual({ heartbeated_by: "owning-bay" });
  });

  // A known limit: two starts of one project that overlap at the wrong moment.
  it("given back too early, is taken again by the regular heartbeat, also over the sponsor's limit", async () => {
    mockSlotLimit = 1;
    await start(3);
    await report(ENDED);
    // the second start takes the slot, then the first one finishes late
    await reserve();
    await markRunning();
    expect((await slot()).state).toBe("released");
    // the second start finishes and finds no slot to mark
    await hostStarted(4);
    expect(await markRunning()).toBe(false);
    expect((await slot()).state).toBe("released");

    // until the next heartbeat the sponsor can start another project
    const other = uuid();
    await slots.reserveProjectRuntimeSlotLocal({
      sponsor_account_id,
      project_id: other,
      owning_bay_id: getConfiguredBayId(),
    });
    await slots.heartbeatProjectRuntimeSlotsBatchLocal({
      slots: [{ sponsor_account_id, project_id, host_id, state: "running" }],
      ttl_ms: HOUR,
    });
    expect(
      (await slots.listProjectRuntimeSlotsLocal({ sponsor_account_id }))
        .map((active) => active.project_id)
        .sort(),
    ).toEqual([project_id, other].sort());
    // from then on the limit holds again
    await expect(
      slots.reserveProjectRuntimeSlotLocal({
        sponsor_account_id,
        project_id: uuid(),
        owning_bay_id: getConfiguredBayId(),
      }),
    ).rejects.toThrow();
  });
});
