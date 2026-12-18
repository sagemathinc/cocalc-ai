/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import type { NebiusQuotaAllowance } from "@cocalc/cloud";
import type { HostCatalog } from "@cocalc/conat/hub/api/hosts";
import {
  applyNebiusQuotasToCatalog,
  clearNebiusQuotaMarks,
  markNebiusQuotaExhausted,
  nebiusGpuQuotaModel,
  nebiusPendingQuotaUse,
  nebiusQuotaExceededName,
  nebiusQuotaMarks,
  nebiusQuotaNeeds,
  nebiusQuotaRefusalMessage,
  nebiusQuotaShortfall,
  NEBIUS_QUOTA_MARK_MS,
} from "./nebius-quota";

function allowance(
  name: string,
  region: string,
  limit: number | undefined,
  usage = 0,
  extra: Partial<NebiusQuotaAllowance> = {},
): NebiusQuotaAllowance {
  return {
    name,
    region,
    limit,
    usage,
    state: "active",
    usage_state: usage ? "used" : "not_used",
    unit: "",
    service: "compute",
    description: "",
    ...extra,
  };
}

const CPU = {
  name: "4vcpu-16gb",
  platform: "cpu-d3",
  vcpus: 4,
  memory_gib: 16,
  gpus: 0,
};
const H100 = {
  name: "1gpu-16vcpu-200gb",
  platform: "gpu-h100-sxm",
  vcpus: 16,
  memory_gib: 200,
  gpus: 1,
};
const H100x8 = { ...H100, name: "8gpu-128vcpu-1600gb", vcpus: 128, gpus: 8 };

describe("what a Nebius preset takes of the quotas", () => {
  it("a CPU-only preset: an instance, its vCPUs and memory (non-GPU)", () => {
    expect(nebiusQuotaNeeds(CPU)).toEqual([
      { quota: "compute.instance.count", amount: 1, unit: "count" },
      { quota: "compute.instance.non-gpu.vcpu", amount: 4, unit: "count" },
      { quota: "compute.instance.non-gpu.memory", amount: 16, unit: "gib" },
    ]);
  });

  it("a GPU preset: its GPUs of the platform's model, not its vCPUs", () => {
    expect(nebiusQuotaNeeds(H100x8)).toEqual([
      { quota: "compute.instance.count", amount: 1, unit: "count" },
      { quota: "compute.instance.gpu.h100", amount: 8, unit: "count" },
    ]);
  });

  it("a new boot disk: one disk and its size of network SSD", () => {
    expect(nebiusQuotaNeeds({ ...H100, boot_disk_gb: 100 })).toEqual([
      { quota: "compute.instance.count", amount: 1, unit: "count" },
      { quota: "compute.instance.gpu.h100", amount: 1, unit: "count" },
      { quota: "compute.disk.count", amount: 1, unit: "count" },
      { quota: "compute.disk.size.network-ssd", amount: 100, unit: "gib" },
    ]);
  });

  it("names the GPU model of each platform", () => {
    expect(nebiusGpuQuotaModel("gpu-h100-sxm")).toBe("h100");
    expect(nebiusGpuQuotaModel("gpu-h200-sxm")).toBe("h200");
    expect(nebiusGpuQuotaModel("gpu-b200-sxm-a")).toBe("b200");
    expect(nebiusGpuQuotaModel("gpu-l40s-a")).toBe("l40s");
    expect(nebiusGpuQuotaModel("gpu-rtx6000")).toBe("rtx6000");
    expect(nebiusGpuQuotaModel("cpu-d3")).toBeUndefined();
    // a GPU preset on an unrecognized platform takes only its instance
    expect(nebiusQuotaNeeds({ ...H100, platform: "weird" })).toEqual([
      { quota: "compute.instance.count", amount: 1, unit: "count" },
    ]);
  });
});

describe("a quota with no room for a preset", () => {
  it("a non-GPU vCPU limit of 0 refuses every CPU-only preset", () => {
    const quotas = [allowance("compute.instance.non-gpu.vcpu", "eu-north1", 0)];
    expect(nebiusQuotaShortfall(quotas, "eu-north1", CPU)).toEqual({
      quota: "compute.instance.non-gpu.vcpu",
      region: "eu-north1",
      needed: 4,
      available: 0,
      limit: 0,
      usage: 0,
      pending: 0,
    });
    // ...but not GPU presets, nor the same preset in another region
    expect(nebiusQuotaShortfall(quotas, "eu-north1", H100)).toBeUndefined();
    expect(nebiusQuotaShortfall(quotas, "us-central1", CPU)).toBeUndefined();
  });

  it("usage equal to the limit refuses: our own VMs are counted", () => {
    const quotas = [allowance("compute.instance.gpu.h100", "eu-north1", 4, 4)];
    expect(nebiusQuotaShortfall(quotas, "eu-north1", H100)?.quota).toBe(
      "compute.instance.gpu.h100",
    );
    // one GPU left: a 1-GPU preset fits, an 8-GPU one doesn't
    const room = [allowance("compute.instance.gpu.h100", "eu-north1", 4, 3)];
    expect(nebiusQuotaShortfall(room, "eu-north1", H100)).toBeUndefined();
    expect(nebiusQuotaShortfall(room, "eu-north1", H100x8)?.needed).toBe(8);
  });

  it("the instances per region: every preset needs one", () => {
    // 12 instances, 12 in use: no CPU or GPU preset fits, though their own
    // quotas have room
    const quotas = [
      allowance("compute.instance.count", "eu-north1", 12, 12),
      allowance("compute.instance.non-gpu.vcpu", "eu-north1", 64),
      allowance("compute.instance.gpu.h100", "eu-north1", 32),
    ];
    for (const machine of [CPU, H100]) {
      expect(nebiusQuotaShortfall(quotas, "eu-north1", machine)).toMatchObject({
        quota: "compute.instance.count",
        needed: 1,
        available: 0,
      });
    }
    // 11 in use, and another VM being created: still full
    const room = [allowance("compute.instance.count", "eu-north1", 12, 11)];
    expect(nebiusQuotaShortfall(room, "eu-north1", CPU)).toBeUndefined();
    expect(
      nebiusQuotaShortfall(
        room,
        "eu-north1",
        CPU,
        nebiusPendingQuotaUse([H100]),
      ),
    ).toMatchObject({ quota: "compute.instance.count", pending: 1 });
  });

  it("a new boot disk needs a disk and its size of network SSD (in bytes)", () => {
    const GiB = 2 ** 30;
    const quotas = (disks: number, ssdUsedGiB: number) => [
      allowance("compute.disk.count", "eu-north1", 32, disks),
      allowance(
        "compute.disk.size.network-ssd",
        "eu-north1",
        1000 * GiB,
        ssdUsedGiB * GiB,
        { unit: "byte" },
      ),
    ];
    const machine = { ...CPU, boot_disk_gb: 100 };
    expect(
      nebiusQuotaShortfall(quotas(31, 900), "eu-north1", machine),
    ).toBeUndefined();
    expect(
      nebiusQuotaShortfall(quotas(32, 0), "eu-north1", machine),
    ).toMatchObject({ quota: "compute.disk.count" });
    expect(
      nebiusQuotaShortfall(quotas(0, 901), "eu-north1", machine),
    ).toMatchObject({
      quota: "compute.disk.size.network-ssd",
      needed: 100,
      available: 99,
    });
    // a start that keeps its boot disk needs neither
    expect(
      nebiusQuotaShortfall(quotas(32, 1000), "eu-north1", CPU),
    ).toBeUndefined();
  });

  it("other VMs being created count against the room left", () => {
    const quotas = [allowance("compute.instance.gpu.h100", "eu-north1", 4, 2)];
    const pending = nebiusPendingQuotaUse([H100, H100, CPU]);
    expect(pending.get("compute.instance.gpu.h100")).toBe(2);
    expect(
      nebiusQuotaShortfall(quotas, "eu-north1", H100, pending),
    ).toMatchObject({ available: 0, pending: 2 });
  });

  it("a quota in an unspecified state is taken at its limit", () => {
    expect(
      nebiusQuotaShortfall(
        [
          allowance("compute.instance.non-gpu.vcpu", "eu-north1", 0, 0, {
            state: "unspecified",
          }),
        ],
        "eu-north1",
        CPU,
      )?.quota,
    ).toBe("compute.instance.non-gpu.vcpu");
  });

  it("a missing quota, no limit, or a deleted one keeps the preset", () => {
    expect(nebiusQuotaShortfall([], "eu-north1", CPU)).toBeUndefined();
    expect(
      nebiusQuotaShortfall(
        [allowance("compute.instance.non-gpu.vcpu", "eu-north1", undefined)],
        "eu-north1",
        CPU,
      ),
    ).toBeUndefined();
    expect(
      nebiusQuotaShortfall(
        [
          allowance("compute.instance.non-gpu.vcpu", "eu-north1", 0, 0, {
            state: "deleted",
          }),
        ],
        "eu-north1",
        CPU,
      ),
    ).toBeUndefined();
  });

  it("a frozen quota has no room; the one in force wins over a deleted one", () => {
    expect(
      nebiusQuotaShortfall(
        [
          allowance("compute.instance.non-gpu.vcpu", "eu-north1", 64, 0, {
            state: "frozen",
          }),
        ],
        "eu-north1",
        CPU,
      )?.available,
    ).toBe(0);
    expect(
      nebiusQuotaShortfall(
        [
          allowance("compute.instance.non-gpu.vcpu", "eu-north1", 0, 0, {
            state: "deleted",
          }),
          allowance("compute.instance.non-gpu.vcpu", "eu-north1", 64),
        ],
        "eu-north1",
        CPU,
      ),
    ).toBeUndefined();
  });
});

describe("a memory quota", () => {
  const GiB = 2 ** 30;
  const quotas = (unit: string, usageGiB: number) => [
    allowance("compute.instance.non-gpu.vcpu", "eu-north1", 64),
    allowance(
      "compute.instance.non-gpu.memory",
      "eu-north1",
      32 * GiB,
      usageGiB * GiB,
      { unit },
    ),
  ];

  it("in bytes is compared in GiB", () => {
    expect(nebiusQuotaShortfall(quotas("byte", 16), "eu-north1", CPU)).toBe(
      undefined,
    );
    expect(
      nebiusQuotaShortfall(quotas("byte", 20), "eu-north1", CPU),
    ).toMatchObject({
      quota: "compute.instance.non-gpu.memory",
      needed: 16,
      available: 12,
    });
  });

  it("in an unknown unit is skipped", () => {
    expect(
      nebiusQuotaShortfall(quotas("furlong", 32), "eu-north1", CPU),
    ).toBeUndefined();
  });
});

describe("the catalog under the quotas", () => {
  const catalog = (): HostCatalog => ({
    provider: "nebius",
    entries: [
      {
        kind: "regions",
        scope: "global",
        payload: [{ name: "eu-north1" }, { name: "us-central1" }],
      },
      {
        kind: "instance_types",
        scope: "global",
        // the CPU preset is in every region (no regions listed)
        payload: [CPU, { ...H100, regions: ["eu-north1", "us-central1"] }],
      },
    ],
  });
  const instanceTypes = (c: HostCatalog) =>
    c.entries.find(({ kind }) => kind === "instance_types")!.payload as any[];

  it("a non-GPU vCPU limit of 0 everywhere hides every CPU-only preset", () => {
    const filtered = applyNebiusQuotasToCatalog(catalog(), [
      allowance("compute.instance.non-gpu.vcpu", "eu-north1", 0),
      allowance("compute.instance.non-gpu.vcpu", "us-central1", 0),
    ]);
    expect(instanceTypes(filtered).map(({ name }) => name)).toEqual([
      H100.name,
    ]);
    const blocked = filtered.entries.find(
      ({ kind }) => kind === "quota_blocked",
    )!.payload;
    expect(blocked).toEqual([
      expect.objectContaining({
        machine_type: CPU.name,
        platform: "cpu-d3",
        region: "eu-north1",
        quota: "compute.instance.non-gpu.vcpu",
      }),
      expect.objectContaining({
        machine_type: CPU.name,
        region: "us-central1",
      }),
    ]);
  });

  it("a quota with no room in one region leaves the preset in the others", () => {
    const filtered = applyNebiusQuotasToCatalog(catalog(), [
      allowance("compute.instance.gpu.h100", "eu-north1", 4, 4),
    ]);
    expect(instanceTypes(filtered)).toEqual([
      CPU,
      { ...H100, regions: ["us-central1"] },
    ]);
  });

  it("no quotas (or a failed read) leave the catalog as it is", () => {
    const original = catalog();
    expect(applyNebiusQuotasToCatalog(original, undefined)).toBe(original);
    expect(applyNebiusQuotasToCatalog(original, [])).toBe(original);
    // quotas with room change nothing but the (empty) blocked list
    expect(
      instanceTypes(
        applyNebiusQuotasToCatalog(original, [
          allowance("compute.instance.non-gpu.vcpu", "eu-north1", 64),
        ]),
      ),
    ).toEqual(instanceTypes(original));
  });
});

describe("a Nebius quota error", () => {
  it("names its quota", () => {
    expect(
      nebiusQuotaExceededName(
        new Error(
          "RESOURCE_EXHAUSTED: Quota limit exceeded: not enough quota compute.instance.non-gpu.vcpu in region eu-north1: requested 2 of 0",
        ),
      ),
    ).toBe("compute.instance.non-gpu.vcpu");
    expect(
      nebiusQuotaExceededName(
        Object.assign(
          new Error("Quota limit exceeded for quota compute.instance.gpu.h100"),
          { code: 8 },
        ),
      ),
    ).toBe("compute.instance.gpu.h100");
  });

  it("is not any other error, e.g. a rate limit", () => {
    expect(
      nebiusQuotaExceededName(
        new Error("RESOURCE_EXHAUSTED: too many requests"),
      ),
    ).toBeUndefined();
    expect(nebiusQuotaExceededName(new Error("NOT_FOUND"))).toBeUndefined();
    expect(nebiusQuotaExceededName(undefined)).toBeUndefined();
  });

  it("is remembered for some hours, as a quota with no room", () => {
    clearNebiusQuotaMarks();
    markNebiusQuotaExhausted(
      "eu-north1",
      "compute.instance.non-gpu.vcpu",
      1000,
    );
    const marks = nebiusQuotaMarks(2000);
    expect(nebiusQuotaShortfall(marks, "eu-north1", CPU)?.quota).toBe(
      "compute.instance.non-gpu.vcpu",
    );
    expect(nebiusQuotaMarks(1000 + NEBIUS_QUOTA_MARK_MS)).toEqual([]);
  });
});

it("the refusal is plain language", () => {
  expect(nebiusQuotaRefusalMessage("eu-north1")).toBe(
    "Nebius has no capacity left for this machine type in eu-north1 for CoCalc right now (quota reached); choose another machine or region",
  );
});
