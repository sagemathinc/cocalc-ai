/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Nebius quotas are read through the tenant's quota allowances (cached),
// fail open, and refuse a machine they leave no room for, counting the other
// VMs being started.

const mockList = jest.fn();
const mockQuery = jest.fn();

jest.mock("@cocalc/cloud", () => ({
  ...jest.requireActual("@cocalc/cloud"),
  NebiusProvider: class {
    listQuotaAllowances(...args: any[]) {
      return mockList(...args);
    }
  },
}));
jest.mock("@cocalc/database/settings/server-settings", () => ({
  getServerSettings: async () => ({}),
}));
jest.mock("@cocalc/server/cloud/nebius-credentials", () => ({
  getNebiusRegionKeys: () => ["eu-north1"],
}));
jest.mock("@cocalc/server/cloud/provider-context", () => ({
  getProviderContext: async () => ({ creds: { parentId: "project-1" } }),
}));
jest.mock("@cocalc/database/pool", () => ({
  __esModule: true,
  default: () => ({ query: (...a: any[]) => mockQuery(...a) }),
}));

import {
  applyNebiusQuotas,
  getNebiusQuotaAllowances,
  invalidateNebiusQuotaCache,
  loadNebiusQuotaAllowances,
  nebiusQuotaRefusal,
} from "./nebius-quota-service";
import {
  clearNebiusQuotaMarks,
  markNebiusQuotaExhausted,
} from "./nebius-quota";

const REFUSAL =
  "Nebius has no capacity left for this machine type in eu-north1 for CoCalc right now (quota reached); choose another machine or region";

const quota = (name: string, limit: number, usage = 0) => ({
  name,
  region: "eu-north1",
  limit,
  usage,
  state: "active",
  usage_state: "used",
  unit: "",
  service: "compute",
  description: "",
});

const CPU = { platform: "cpu-d3", vcpus: 2, memory_gib: 8, gpus: 0 };
const H100 = { platform: "gpu-h100-sxm", vcpus: 16, memory_gib: 200, gpus: 1 };

beforeEach(() => {
  invalidateNebiusQuotaCache();
  clearNebiusQuotaMarks();
  mockList.mockReset();
  mockQuery.mockReset();
  mockQuery.mockResolvedValue({ rows: [] });
});

describe("reading Nebius quotas", () => {
  it("caches them, and reads them again when fresh is asked", async () => {
    mockList.mockResolvedValue([quota("compute.instance.non-gpu.vcpu", 0)]);
    await getNebiusQuotaAllowances();
    await getNebiusQuotaAllowances();
    expect(mockList).toHaveBeenCalledTimes(1);
    expect(mockList.mock.calls[0][0]).toEqual({ parentId: "project-1" });
    await getNebiusQuotaAllowances({ fresh: true });
    expect(mockList).toHaveBeenCalledTimes(2);
  });

  it("fails open: a read failure offers everything (and is cached)", async () => {
    mockList.mockRejectedValue(new Error("PERMISSION_DENIED"));
    expect(await loadNebiusQuotaAllowances()).toBeUndefined();
    expect(await loadNebiusQuotaAllowances()).toBeUndefined();
    expect(mockList).toHaveBeenCalledTimes(1);
    expect(
      await nebiusQuotaRefusal({ region: "eu-north1", machine: CPU }),
    ).toBeUndefined();
    const catalog = { provider: "nebius", entries: [] } as any;
    expect(await applyNebiusQuotas(catalog)).toBe(catalog);
  });

  it("without quotas, a quota a failed start named still refuses", async () => {
    mockList.mockRejectedValue(new Error("PERMISSION_DENIED"));
    markNebiusQuotaExhausted("eu-north1", "compute.instance.non-gpu.vcpu");
    expect(
      await nebiusQuotaRefusal({ region: "eu-north1", machine: CPU }),
    ).toBe(REFUSAL);
    expect(
      await nebiusQuotaRefusal({ region: "eu-north1", machine: H100 }),
    ).toBeUndefined();
  });
});

describe("the refusal of a machine", () => {
  it("is the plain-language error when its quota has no room", async () => {
    mockList.mockResolvedValue([quota("compute.instance.non-gpu.vcpu", 0)]);
    expect(
      await nebiusQuotaRefusal({ region: "eu-north1", machine: CPU }),
    ).toBe(REFUSAL);
    // no database read needed for that
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it("counts other VMs being started, not the VM itself", async () => {
    mockList.mockResolvedValue([quota("compute.instance.gpu.h100", 4, 3)]);
    // one GPU left, and nobody else starting: room
    expect(
      await nebiusQuotaRefusal({
        region: "eu-north1",
        machine: H100,
        exclude_vm_id: "vm-1",
      }),
    ).toBeUndefined();
    expect(mockQuery.mock.calls[0][1]).toEqual([
      "eu-north1",
      "vm-1",
      // a restart commits "starting" (scheduled-stop.ts), a recovery
      // "recovering": both may not have their instance yet
      [
        "requested",
        "provisioning",
        "starting",
        "recovering",
        "stopping",
        "stopped",
      ],
    ]);
    // another H100 VM is being created: no room for this one
    mockQuery.mockResolvedValue({
      rows: [
        {
          cpu: 16,
          ram_gb: 200,
          gpu_count: 1,
          provider_spec: { platform: "gpu-h100-sxm" },
        },
      ],
    });
    expect(
      await nebiusQuotaRefusal({
        region: "eu-north1",
        machine: H100,
        exclude_vm_id: "vm-1",
      }),
    ).toBe(REFUSAL);
  });

  it("counts a pending VM's new boot disk only when its start creates one", async () => {
    const GiB = 2 ** 30;
    mockList.mockResolvedValue([
      quota("compute.disk.count", 32, 31),
      {
        ...quota("compute.disk.size.network-ssd", 1000 * GiB, 0),
        unit: "byte",
      },
    ]);
    const pendingRow = (metadata: any, state = "stopped") => ({
      state,
      cpu: 16,
      ram_gb: 200,
      gpu_count: 1,
      provider_spec: { platform: "gpu-h100-sxm" },
      boot_disk_gb: 100,
      home_volume_id: null,
      metadata,
    });
    const refusal = () =>
      nebiusQuotaRefusal({
        region: "eu-north1",
        machine: { ...H100, boot_disk_gb: 100 },
      });
    // a VM whose stop keeps its boot disk creates none: room for this one
    mockQuery.mockResolvedValue({ rows: [pendingRow({})] });
    expect(await refusal()).toBeUndefined();
    // a cloud /home VM creates one, and so does a new VM: no room
    mockQuery.mockResolvedValue({
      rows: [pendingRow({ cloud_home: true, temporary_home: true })],
    });
    expect(await refusal()).toBe(REFUSAL);
    mockQuery.mockResolvedValue({ rows: [pendingRow({}, "requested")] });
    expect(await refusal()).toBe(REFUSAL);
  });

  it("fails open when the pending VMs can't be counted", async () => {
    mockList.mockResolvedValue([quota("compute.instance.gpu.h100", 4, 3)]);
    mockQuery.mockRejectedValue(new Error("db down"));
    expect(
      await nebiusQuotaRefusal({ region: "eu-north1", machine: H100 }),
    ).toBeUndefined();
  });
});
