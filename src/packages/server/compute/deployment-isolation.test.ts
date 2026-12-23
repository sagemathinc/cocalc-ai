/*
 * This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 * License: MS-RSL - see LICENSE.md for details
 */
import { reconcileComputeProviderInventory } from "./worker";
import {
  listProviderComputeInventory,
  stopOrphanProviderComputeInstance,
  deleteOrphanProviderComputeInstance,
  deleteOrphanProviderComputeBootDisk,
  deleteOrphanProviderComputeAddress,
} from "./provider";
import { listManagedVmDnsRecords, deleteHostDns } from "../cloud/dns";
import { observeComputeOrphan, updateComputeOrphan } from "./orphans";
import {
  managedComputeVmProviderName,
  computeVmDnsLabelPrefix,
} from "./resource-names";

jest.mock("./config", () => ({
  getComputeVmConfig: async () => ({ environment: "development" }),
}));
jest.mock("./db", () => ({ listComputeVmsForInventory: async () => [] }));
jest.mock("./volume-db", () => ({
  listComputeVolumesForInventory: async () => [],
}));
jest.mock("./provider", () => ({
  listProviderComputeInventory: jest.fn(),
  stopOrphanProviderComputeInstance: jest.fn(),
  deleteOrphanProviderComputeInstance: jest.fn(),
  deleteOrphanProviderComputeBootDisk: jest.fn(),
  deleteOrphanProviderComputeAddress: jest.fn(),
}));
jest.mock("../cloud/dns", () => ({
  listManagedVmDnsRecords: jest.fn(),
  deleteHostDns: jest.fn(),
}));
jest.mock("./orphans", () => ({
  computeOrphanId: (v) => v.resource_id,
  observeComputeOrphan: jest.fn(),
  updateComputeOrphan: jest.fn(),
  resolveAbsentComputeOrphans: jest.fn(),
}));

const deployment = process.env.COCALC_COMPUTE_DEPLOYMENT_ID;
afterEach(() => {
  if (deployment == null) delete process.env.COCALC_COMPUTE_DEPLOYMENT_ID;
  else process.env.COCALC_COMPUTE_DEPLOYMENT_ID = deployment;
});

it.each(["gcp", "nebius"])(
  "worker never remediates another deployment's %s resources",
  async (provider) => {
    jest.clearAllMocks();
    process.env.COCALC_COMPUTE_DEPLOYMENT_ID = "other-live-hub";
    const foreign = managedComputeVmProviderName("a".repeat(32), "development");
    const foreignDns = `${computeVmDnsLabelPrefix()}${"a".repeat(32)}.example.test`;
    process.env.COCALC_COMPUTE_DEPLOYMENT_ID = "isolated-19200";
    const own = managedComputeVmProviderName("b".repeat(32), "development");
    const names = [foreign, "cocalc-development-vm-" + "c".repeat(24), own];
    (listProviderComputeInventory as jest.Mock).mockResolvedValue({
      instances: names.map((name) => ({
        provider,
        name,
        instance_id: name,
        zone: "z",
        region: "r",
      })),
      disks: names.map((name) => ({ provider, name: `${name}-boot` })),
      addresses: names.map((name) => ({
        provider,
        id: `${name}-ip`,
        name: `${name}-ip`,
      })),
      disks_observed: true,
      addresses_observed: true,
    });
    (listManagedVmDnsRecords as jest.Mock).mockResolvedValue([
      { name: foreignDns, record_id: "foreign" },
    ]);
    (observeComputeOrphan as jest.Mock).mockImplementation(async (v) => ({
      ...v,
      id: v.resource_id,
      observation_count: 1,
    }));
    await reconcileComputeProviderInventory();
    expect(stopOrphanProviderComputeInstance).toHaveBeenCalledTimes(1);
    expect(stopOrphanProviderComputeInstance).toHaveBeenCalledWith(
      expect.objectContaining({ resource_name: own }),
      { beforeDelete: false },
    );
    expect(observeComputeOrphan).toHaveBeenCalledTimes(3);
    expect(deleteOrphanProviderComputeInstance).not.toHaveBeenCalled();
    expect(deleteOrphanProviderComputeBootDisk).not.toHaveBeenCalled();
    expect(deleteOrphanProviderComputeAddress).not.toHaveBeenCalled();
    expect(deleteHostDns).not.toHaveBeenCalled();
    jest.clearAllMocks();
    delete process.env.COCALC_COMPUTE_DEPLOYMENT_ID;
    await reconcileComputeProviderInventory();
    expect(observeComputeOrphan).not.toHaveBeenCalled();
    expect(stopOrphanProviderComputeInstance).not.toHaveBeenCalled();
  },
);

describe("a leftover instance that can't be stopped", () => {
  const past = new Date(Date.now() - 1000);
  const future = new Date(Date.now() + 60_000);
  const run = async (row: object) => {
    jest.clearAllMocks();
    process.env.COCALC_COMPUTE_DEPLOYMENT_ID = "isolated-19200";
    const name = managedComputeVmProviderName("b".repeat(32), "development");
    (listProviderComputeInventory as jest.Mock).mockResolvedValue({
      instances: [
        { provider: "nebius", name, instance_id: "id-left", region: "r" },
      ],
      disks: [],
      addresses: [],
    });
    (listManagedVmDnsRecords as jest.Mock).mockResolvedValue([]);
    (observeComputeOrphan as jest.Mock).mockResolvedValue({
      id: "row",
      ...row,
    });
    await reconcileComputeProviderInventory();
    return {
      deletes: (deleteOrphanProviderComputeInstance as jest.Mock).mock.calls
        .length,
      opts: (stopOrphanProviderComputeInstance as jest.Mock).mock.calls[0][1],
      update: (updateComputeOrphan as jest.Mock).mock.calls[0][1],
    };
  };

  it("may be deleted only when seen twice and after the grace time", async () => {
    const stop = stopOrphanProviderComputeInstance as jest.Mock;
    stop.mockRejectedValue(new Error("refused"));
    for (const [observation_count, eligible_delete_at, beforeDelete] of [
      [1, past, false],
      [2, future, false],
      [2, null, false],
      [2, past, true],
    ]) {
      const { deletes, opts, update } = await run({
        observation_count,
        eligible_delete_at,
      });
      expect(deletes).toBe(0);
      expect(opts).toEqual({ beforeDelete });
      expect(update).toEqual({ state: "error", last_error: "Error: refused" });
    }
  });

  it("in error, is deleted and not recorded as stopped; else it is deleted later", async () => {
    const row = { observation_count: 2, eligible_delete_at: past };
    const stop = stopOrphanProviderComputeInstance as jest.Mock;
    stop.mockResolvedValue(true);
    expect(await run(row)).toMatchObject({
      deletes: 0,
      update: { state: "stopped", stopped_at: expect.any(Date) },
    });
    stop.mockResolvedValue(false);
    const { deletes, update } = await run(row);
    expect(deletes).toBe(1);
    expect(update).toEqual({
      state: "deleted",
      resolved_at: expect.any(Date),
      last_error: null,
    });
    // (it still exists)
    (deleteOrphanProviderComputeInstance as jest.Mock).mockRejectedValueOnce(
      new Error("still exists"),
    );
    expect((await run(row)).update).toEqual({
      state: "error",
      last_error: "Error: still exists",
    });
  });
});
