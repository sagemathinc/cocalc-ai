/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { listProjectHostRuntimeDeployments } from "@cocalc/database/postgres/project-host-runtime-deployments";

import { loadTrustedEffectiveRuntimeDeployments } from "./host-software-admin";
import {
  SIZED_INVENTORY_MAX_WAIT_MS,
  SIZED_INVENTORY_MIN_INTERVAL_MS,
  getHostRuntimeDeploymentStatusInternal,
  resetSizedInventoryStateForTests,
  resolveRuntimeStatusIncludeSizes,
  sizedInventoryForHost,
} from "./hosts-runtime-deployment-status";

jest.mock("@cocalc/database/pool", () => ({
  __esModule: true,
  default: jest.fn(),
}));

jest.mock("@cocalc/database/postgres/project-host-runtime-deployments", () => ({
  listProjectHostRuntimeDeployments: jest.fn(),
}));

jest.mock("./host-software-admin", () => ({
  loadTrustedEffectiveRuntimeDeployments: jest.fn(),
}));

const HOST_ID = "00000000-0000-4000-8000-000000000001";
const RUNNING = new Set(["running"]);

const inventory = [
  {
    artifact: "project-bundle",
    current_version: "v2",
    installed_versions: ["v1", "v2"],
  },
];
const sizedInventory = [
  {
    ...inventory[0],
    installed_bytes_total: 300,
    version_bytes: [
      { version: "v1", bytes: 100 },
      { version: "v2", bytes: 200 },
    ],
  },
];

function makeClient() {
  return {
    getManagedComponentStatus: jest.fn(async () => []),
    getInstalledRuntimeArtifacts: jest.fn(
      async (opts?: { include_sizes?: boolean }) =>
        opts?.include_sizes ? sizedInventory : inventory,
    ),
    getHostAgentStatus: jest.fn(async () => undefined),
  };
}

function status(
  client: ReturnType<typeof makeClient>,
  include_sizes?: boolean,
) {
  return getHostRuntimeDeploymentStatusInternal({
    id: HOST_ID,
    row: { id: HOST_ID, status: "running", metadata: {} },
    running_statuses: RUNNING,
    hostControlClient: async () => client,
    ...(include_sizes == null ? {} : { include_sizes }),
  });
}

function bundle(result: { observed_artifacts: any[] }): any {
  return result.observed_artifacts.find(
    (x: any) => x.artifact === "project-bundle",
  );
}

function sizedCalls(client: ReturnType<typeof makeClient>) {
  return client.getInstalledRuntimeArtifacts.mock.calls.filter(
    ([opts]) => opts?.include_sizes === true,
  ).length;
}

beforeEach(() => {
  resetSizedInventoryStateForTests();
  jest.mocked(listProjectHostRuntimeDeployments).mockResolvedValue([]);
  jest.mocked(loadTrustedEffectiveRuntimeDeployments).mockResolvedValue([]);
});

afterEach(() => {
  jest.useRealTimers();
});

describe("resolveRuntimeStatusIncludeSizes", () => {
  it("is off by default and does not look up the account", async () => {
    const isAdmin = jest.fn(async () => true);
    await expect(
      resolveRuntimeStatusIncludeSizes({ account_id: "a", isAdmin }),
    ).resolves.toBe(false);
    await expect(
      resolveRuntimeStatusIncludeSizes({
        include_sizes: false,
        account_id: "a",
        isAdmin,
      }),
    ).resolves.toBe(false);
    expect(isAdmin).not.toHaveBeenCalled();
  });

  it("refuses sizes for a non-admin", async () => {
    const isAdmin = jest.fn(async () => false);
    await expect(
      resolveRuntimeStatusIncludeSizes({
        include_sizes: true,
        account_id: "a",
        isAdmin,
      }),
    ).rejects.toThrow("only available to admins");
    expect(isAdmin).toHaveBeenCalledWith("a");
  });

  it("refuses sizes without an account", async () => {
    const isAdmin = jest.fn(async () => true);
    await expect(
      resolveRuntimeStatusIncludeSizes({ include_sizes: true, isAdmin }),
    ).rejects.toThrow("only available to admins");
    expect(isAdmin).not.toHaveBeenCalled();
  });

  it("allows sizes for an admin", async () => {
    await expect(
      resolveRuntimeStatusIncludeSizes({
        include_sizes: true,
        account_id: "a",
        isAdmin: async () => true,
      }),
    ).resolves.toBe(true);
  });
});

describe("getHostRuntimeDeploymentStatusInternal artifact sizes", () => {
  it("does not walk sizes by default, and missing sizes stay undefined", async () => {
    const client = makeClient();
    const result = await status(client);
    expect(client.getInstalledRuntimeArtifacts).toHaveBeenCalledTimes(1);
    expect(client.getInstalledRuntimeArtifacts).toHaveBeenCalledWith({
      include_sizes: false,
    });
    const observed = bundle(result);
    expect(observed).toBeDefined();
    expect(observed.installed_bytes_total).toBeUndefined();
    expect(observed.version_bytes).toBeUndefined();
    expect(result.observation_error).toBeUndefined();
  });

  it("a refused non-admin request never reaches the host", async () => {
    const client = makeClient();
    const hostControlClient = jest.fn(async () => client);
    const run = async () =>
      getHostRuntimeDeploymentStatusInternal({
        id: HOST_ID,
        row: { id: HOST_ID, status: "running", metadata: {} },
        running_statuses: RUNNING,
        hostControlClient,
        include_sizes: await resolveRuntimeStatusIncludeSizes({
          include_sizes: true,
          account_id: "a",
          isAdmin: async () => false,
        }),
      });
    await expect(run()).rejects.toThrow("only available to admins");
    expect(hostControlClient).not.toHaveBeenCalled();
    expect(client.getInstalledRuntimeArtifacts).not.toHaveBeenCalled();
  });

  it("walks sizes when an admin opts in", async () => {
    const client = makeClient();
    const result = await status(client, true);
    expect(client.getInstalledRuntimeArtifacts).toHaveBeenCalledTimes(1);
    expect(client.getInstalledRuntimeArtifacts).toHaveBeenCalledWith({
      include_sizes: true,
    });
    const observed = bundle(result);
    expect(observed.installed_bytes_total).toBe(300);
  });

  it("concurrent admin calls share one walk", async () => {
    const client = makeClient();
    let release: (value: any[]) => void = () => {};
    client.getInstalledRuntimeArtifacts.mockImplementation(
      (opts?: { include_sizes?: boolean }) =>
        opts?.include_sizes
          ? new Promise<any[]>((resolve) => {
              release = resolve;
            })
          : Promise.resolve(inventory),
    );
    const calls = [
      status(client, true),
      status(client, true),
      status(client, true),
    ];
    for (let i = 0; i < 100 && sizedCalls(client) === 0; i++) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    // let every call reach the sizes step before the walk finishes
    for (let i = 0; i < 10; i++) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(sizedCalls(client)).toBe(1);
    release(sizedInventory);
    const results = await Promise.all(calls);
    expect(sizedCalls(client)).toBe(1);
    for (const result of results) {
      expect(bundle(result).installed_bytes_total).toBe(300);
    }
  });

  it("a sized read failure falls back to stored metadata without sizes", async () => {
    const client = makeClient();
    client.getInstalledRuntimeArtifacts.mockImplementation(
      async (opts?: { include_sizes?: boolean }) => {
        if (opts?.include_sizes) throw new Error("boom");
        return inventory;
      },
    );
    const result = await status(client, true);
    expect(sizedCalls(client)).toBe(1);
    expect(bundle(result)).toBeDefined();
    expect(bundle(result).installed_bytes_total).toBeUndefined();
    expect(bundle(result).version_bytes).toBeUndefined();
  });
});

describe("sizedInventoryForHost", () => {
  it("reuses a successful result within the interval, then reads again", async () => {
    let t = 1_000_000;
    const now = () => t;
    const read = jest.fn(async () => sizedInventory);
    await sizedInventoryForHost(HOST_ID, read, now);
    t += SIZED_INVENTORY_MIN_INTERVAL_MS - 1;
    await expect(sizedInventoryForHost(HOST_ID, read, now)).resolves.toBe(
      sizedInventory,
    );
    expect(read).toHaveBeenCalledTimes(1);
    t += 2;
    await sizedInventoryForHost(HOST_ID, read, now);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("keeps hosts independent", async () => {
    const read = jest.fn(async () => sizedInventory);
    await Promise.all([
      sizedInventoryForHost("host-a", read),
      sizedInventoryForHost("host-b", read),
    ]);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("releases the in-flight slot on error and rate limits the next walk", async () => {
    let t = 1_000_000;
    const now = () => t;
    const read = jest.fn(async () => {
      throw new Error("boom");
    });
    await expect(sizedInventoryForHost(HOST_ID, read, now)).rejects.toThrow(
      "boom",
    );
    // a new walk is refused within the interval, without calling read
    await expect(sizedInventoryForHost(HOST_ID, read, now)).rejects.toThrow(
      "read recently",
    );
    expect(read).toHaveBeenCalledTimes(1);
    t += SIZED_INVENTORY_MIN_INTERVAL_MS;
    const ok = jest.fn(async () => sizedInventory);
    await expect(sizedInventoryForHost(HOST_ID, ok, now)).resolves.toBe(
      sizedInventory,
    );
    expect(ok).toHaveBeenCalledTimes(1);
  });

  it("releases the in-flight slot when a synchronous read throws", async () => {
    let t = 1_000_000;
    const now = () => t;
    const read = jest.fn((): Promise<any[]> => {
      throw new Error("sync boom");
    });
    await expect(sizedInventoryForHost(HOST_ID, read, now)).rejects.toThrow(
      "sync boom",
    );
    t += SIZED_INVENTORY_MIN_INTERVAL_MS;
    const ok = jest.fn(async () => sizedInventory);
    await expect(sizedInventoryForHost(HOST_ID, ok, now)).resolves.toBe(
      sizedInventory,
    );
  });

  it("times out a hung read, releases the slot, and rate limits the next walk", async () => {
    jest.useFakeTimers();
    let t = 1_000_000;
    const now = () => t;
    const hung = jest.fn(() => new Promise<any[]>(() => {}));
    const first = sizedInventoryForHost(HOST_ID, hung, now);
    const second = sizedInventoryForHost(HOST_ID, hung, now);
    expect(second).toBe(first);
    const settled = expect(first).rejects.toThrow("timed out");
    await jest.advanceTimersByTimeAsync(SIZED_INVENTORY_MAX_WAIT_MS);
    await settled;
    expect(hung).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
    // the timed out walk may still be running on the host: no new walk yet
    await expect(sizedInventoryForHost(HOST_ID, hung, now)).rejects.toThrow(
      "read recently",
    );
    expect(hung).toHaveBeenCalledTimes(1);
    t += SIZED_INVENTORY_MIN_INTERVAL_MS;
    const ok = jest.fn(async () => sizedInventory);
    await expect(sizedInventoryForHost(HOST_ID, ok, now)).resolves.toBe(
      sizedInventory,
    );
  });

  it("clears its timer on success", async () => {
    jest.useFakeTimers();
    await sizedInventoryForHost(HOST_ID, async () => sizedInventory);
    expect(jest.getTimerCount()).toBe(0);
  });
});
