/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Hyperstack rate estimates: a VM is its flavor and public IP while running
// (a stopped VM has neither), a volume is Cloud-SSD per GB running or
// stopped, list price plus the site surcharge.

jest.mock("@cocalc/database/settings/server-settings", () => ({
  getServerSettings: async () => ({
    project_hosts_hyperstack_surcharge_percent: 10,
  }),
}));
jest.mock("@cocalc/server/compute/providers/hyperstack-catalog", () => ({
  loadHyperstackPriceIndex: async () =>
    new Map([
      ["A100-80G-PCIe", 1.4],
      ["PublicIP", 0.0067],
      ["Cloud-SSD", 0.0001],
    ]),
  findHyperstackFlavor: async (name: string, region: string) =>
    name === "n3-A100x1" && region === "CANADA-1"
      ? {
          name,
          cpu: 28,
          ram: 120,
          disk: 100,
          gpu: "A100-80G-PCIe",
          gpu_count: 1,
        }
      : undefined,
}));

import { estimateDedicatedHostRate } from "./spend";

const base = { provider: "hyperstack", region: "CANADA-1" } as const;

it("a running VM is its GPUs and IP, plus the surcharge", async () => {
  const rate = await estimateDedicatedHostRate({
    ...base,
    machine_type: "n3-A100x1",
    billing_state: "running",
  });
  expect(Number(rate!.hourly_cost_usd)).toBeCloseTo((1.4 + 0.0067) * 1.1, 6);
  expect(rate!.pricing_snapshot.components.map((c) => c.key)).toEqual([
    "gpu",
    "public_ipv4",
  ]);
});

it("a stopped VM costs nothing (its volume is billed as a volume)", async () => {
  const rate = await estimateDedicatedHostRate({
    ...base,
    machine_type: "n3-A100x1",
    billing_state: "stopped",
  });
  expect(Number(rate!.hourly_cost_usd)).toBe(0);
});

it("a volume is Cloud-SSD per GB, running or stopped", async () => {
  for (const billing_state of ["running", "stopped"] as const) {
    const rate = await estimateDedicatedHostRate({
      ...base,
      disk_gb: 50,
      billing_state,
    });
    expect(Number(rate!.hourly_cost_usd)).toBeCloseTo(50 * 0.0001 * 1.1, 6);
  }
});

it("an unknown flavor has no rate", async () => {
  await expect(
    estimateDedicatedHostRate({ ...base, machine_type: "nope" }),
  ).resolves.toBeUndefined();
});
