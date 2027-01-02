/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import {
  cloudHomeMaintenance,
  cloudHomeTasks,
  hubRunnerTask,
  type CloudHomeTask,
} from "./maintenance";

let mockSettings: Record<string, unknown> = {};
jest.mock("@cocalc/database/settings/server-settings", () => ({
  getServerSettings: async () => mockSettings,
}));
const mockLock = jest.fn(async ({ fn }) => await fn());
jest.mock("@cocalc/database/pool", () => ({
  __esModule: true,
  default: jest.fn(),
  withSessionAdvisoryLock: (opts) => mockLock(opts),
}));
const mockAdminAlert = jest.fn(async (_: { body: string }) => {});
jest.mock("@cocalc/server/messages/admin-alert", () => ({
  __esModule: true,
  default: (opts) => mockAdminAlert(opts),
}));
const mockStart = jest.fn(async () => {});
jest.mock("./hub-run", () => ({ startHubSbCloudRunner: () => mockStart() }));
const mockRan: string[] = [];
function mockTask(name: string) {
  return async () => {
    mockRan.push(name);
  };
}
jest.mock("./buckets", () => ({
  checkCloudHomeBucketsWhenDue: mockTask("bucket-check"),
  alertCloudHomeBuckets: mockTask("bucket-alert"),
}));
jest.mock("./deletion", () => ({
  cleanUpDeletedCloudVolumes: mockTask("deletion"),
  alertStuckCloudVolumeDeletions: mockTask("deletion-alert"),
}));
jest.mock("./charge", () => ({ chargeCloudHomes: mockTask("charge") }));
jest.mock("./held-servers", () => ({
  alertHeldServers: mockTask("held-servers"),
  alertUndecidedStops: mockTask("undecided-stops"),
}));
jest.mock("./retention", () => ({
  cleanUpCloudHomes: mockTask("cleanup"),
  alertCleanup: mockTask("cleanup-alert"),
}));
jest.mock("./storage-meter", () => ({
  runCloudStorageMeter: mockTask("meter"),
  alertUnmeteredCloudVolumes: mockTask("meter-alert"),
}));

beforeEach(() => {
  jest.useFakeTimers();
  mockSettings = {};
  mockRan.length = 0;
  jest.clearAllMocks();
});
afterEach(() => jest.useRealTimers());

const settle = async () => await jest.advanceTimersByTimeAsync(0);

describe("the tasks", () => {
  it("runs all of them, the alerts by one hub at a time", async () => {
    cloudHomeMaintenance()();
    await settle();
    expect([...mockRan].sort()).toEqual([
      "bucket-alert",
      "bucket-check",
      "charge",
      "cleanup",
      "cleanup-alert",
      "deletion",
      "deletion-alert",
      "held-servers",
      "meter",
      "meter-alert",
      "undecided-stops",
    ]);
    expect(mockStart).toHaveBeenCalledTimes(1);
    expect(mockLock.mock.calls.map(([{ lockKey }]) => lockKey).sort()).toEqual([
      "cloud-home-bucket-alert",
      "cloud-home-charge",
      "cloud-home-cleanup-alert",
      "cloud-home-deletion-alert",
      "cloud-home-held-servers",
      "cloud-home-meter-alert",
      "cloud-home-undecided-stops",
    ]);
  });

  it("runs the meter several times an hour", () => {
    const meter = cloudHomeTasks().find(({ name }) => name === "meter")!;
    expect(meter.every_ms).toBeLessThanOrEqual(20 * 60_000);
  });
});

describe("one pass", () => {
  const task = (name: string, run: () => Promise<unknown>): CloudHomeTask => ({
    name,
    every_ms: 60_000,
    run,
  });

  it("starts a task again only when it is due", async () => {
    const run = jest.fn(async () => {});
    const pass = cloudHomeMaintenance([task("a", run)]);
    pass();
    await jest.advanceTimersByTimeAsync(59_999);
    pass();
    expect(run).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    pass();
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("isn't held up by a task that hangs, and doesn't start that one twice", async () => {
    let finish = () => {};
    const hangs = jest.fn(
      async () => await new Promise<void>((resolve) => (finish = resolve)),
    );
    const alert = jest.fn(async () => {});
    const pass = cloudHomeMaintenance([
      task("work", hangs),
      task("alert", alert),
    ]);
    for (let i = 0; i < 3; i++) {
      pass();
      await jest.advanceTimersByTimeAsync(60_000);
    }
    expect(hangs).toHaveBeenCalledTimes(1);
    expect(alert).toHaveBeenCalledTimes(3);
    finish();
    await settle();
    pass();
    expect(hangs).toHaveBeenCalledTimes(2);
  });

  it("goes on after a failure, also one that is thrown at once", async () => {
    const fails = jest.fn((): Promise<unknown> => {
      throw new Error("no");
    });
    const next = jest.fn(async () => {});
    const pass = cloudHomeMaintenance([task("a", fails), task("b", next)]);
    pass();
    await jest.advanceTimersByTimeAsync(60_000);
    pass();
    expect(fails).toHaveBeenCalledTimes(2);
    expect(next).toHaveBeenCalledTimes(2);
  });
});

describe("whether this hub can run sb-cloud", () => {
  it("is asked until it can", async () => {
    mockStart.mockRejectedValueOnce(new Error("no sandbox"));
    const run = hubRunnerTask();
    await run();
    await run();
    await run();
    expect(mockStart).toHaveBeenCalledTimes(2);
  });

  it("is told to admins only on a site with buckets", async () => {
    mockStart.mockRejectedValue(new Error("no sandbox"));
    const run = hubRunnerTask();
    await run();
    expect(mockAdminAlert).not.toHaveBeenCalled();
    mockSettings = { managed_vm_home_buckets: "weur=b" };
    await run();
    expect(mockAdminAlert).toHaveBeenCalledTimes(1);
    expect(mockAdminAlert.mock.calls[0][0].body).toContain("no sandbox");
    mockStart.mockReset();
  });
});
