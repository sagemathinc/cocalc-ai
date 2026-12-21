/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// TEST-ONLY SEAM: every Hyperstack path is blocked in code (see
// compute/providers/hyperstack-block); these tests exercise the logic behind
// the block, so they replace it here. The block's own tests don't.
jest.mock("@cocalc/server/compute/providers/hyperstack-block", () => ({
  HYPERSTACK_BLOCKED_UNTIL_FRESH_PROOF_FIXES: false,
  hyperstackBlocked: () => false,
}));

let mockSettings: any = {};
jest.mock("@cocalc/database/settings/server-settings", () => ({
  getServerSettings: async () => mockSettings,
}));
const mockGetFlavors = jest.fn();
jest.mock("@cocalc/cloud/hyperstack/client", () => ({
  getFlavors: (...a: any[]) => mockGetFlavors(...a),
  getStocks: async () => [],
  getImages: async () => [],
  getPricebook: async () => [],
}));

import {
  hyperstackCatalogMachines,
  hyperstackHostCatalog,
  hyperstackMachines,
  loadHyperstackMachines,
} from "./hyperstack-catalog";

const price = (name: string, original_value: string) => ({
  name,
  value: original_value,
  original_value,
  start_time: "2024-01-01T00:00:00",
  end_time: null,
});
const PRICES = [
  price("PublicIP", "0.0067"),
  price("vCPU (cpu-only-flavors)", "0.05"),
  price("RAM (cpu-only-flavors)", "0.025"),
  price("hypervisor-local-storage (cpu-only-flavors)", "0.000483871"),
  price("A100-80G-PCIe", "1.4"),
  // priced, so only the spot exclusion keeps the -spot flavor out
  price("A100-80G-PCIe-spot", "1.33"),
];
const flavor = (name: string, extra: any = {}) => ({
  name,
  region_name: "CANADA-1",
  cpu: 8,
  ram: 32,
  disk: 100,
  ephemeral: 0,
  gpu: "",
  gpu_count: 0,
  stock_available: true,
  ...extra,
});
const DATA: any = {
  flavors: [
    {
      gpu: "",
      region_name: "CANADA-1",
      flavors: [
        flavor("n1-cpu-small", { cpu: 4, ram: 4 }),
        flavor("n1-cpu-large", { cpu: 16, ram: 64 }),
        flavor("n3-A100x1", {
          cpu: 28,
          ram: 120,
          ephemeral: 750,
          gpu: "A100-80G-PCIe",
          gpu_count: 1,
        }),
        flavor("n3-A100x1-spot", {
          cpu: 28,
          ram: 120,
          gpu: "A100-80G-PCIe-spot",
          gpu_count: 1,
        }),
        flavor("n3-H100x1", {
          cpu: 28,
          ram: 180,
          gpu: "H100-80G-PCIe",
          gpu_count: 1,
        }),
        flavor("n1-cpu-medium", { cpu: 8, ram: 32, stock_available: false }),
      ],
    },
  ],
  stocks: [
    {
      region: "CANADA-1",
      "stock-type": "GPU",
      models: [{ model: "A100-80G-PCIe", available: "10+" }],
    },
  ],
  images: [],
  prices: PRICES,
};

describe("hyperstackMachines", () => {
  const machines = hyperstackMachines(DATA, {
    now: Date.parse("2026-12-12T00:00:00Z"),
  });

  it("offers priced, non-spot flavors with at least 8 GB", () => {
    expect(machines.map((m) => m.name)).toEqual([
      "n1-cpu-medium",
      "n1-cpu-large",
      "n3-A100x1",
    ]);
  });

  it("carries stock and the list price", () => {
    const a100 = machines.find((m) => m.name === "n3-A100x1")!;
    expect(a100).toMatchObject({
      gpu_type: "A100-80G-PCIe",
      gpu_count: 1,
      disk_gb: 100,
      ephemeral_gb: 750,
      stock: "10+",
      in_stock: true,
    });
    expect(a100.usd_per_hour).toBeCloseTo(1.4 + 0.0067, 8);
    expect(machines.find((m) => m.name === "n1-cpu-medium")).toMatchObject({
      stock: "0",
      in_stock: false,
    });
  });

  it("puts the surcharge in the customer price of the catalog", () => {
    const catalog = hyperstackHostCatalog(machines, 0.25);
    const a100 = hyperstackCatalogMachines(catalog).find(
      (m) => m.name === "n3-A100x1",
    ) as any;
    expect(a100.customer_usd_per_hour).toBeCloseTo((1.4 + 0.0067) * 1.25, 8);
    expect(catalog.entries.find((e) => e.kind === "regions")?.payload).toEqual([
      { name: "CANADA-1" },
    ]);
  });
});

describe("loadHyperstackMachines", () => {
  beforeEach(() => mockGetFlavors.mockReset());

  it("is undefined (nothing offered) unless enabled with a key", async () => {
    mockSettings = {
      hyperstack_api_key: "k",
      compute_vm_hyperstack_enabled: false,
    };
    await expect(loadHyperstackMachines()).resolves.toBeUndefined();
    mockSettings = { compute_vm_hyperstack_enabled: true };
    await expect(loadHyperstackMachines()).resolves.toBeUndefined();
    expect(mockGetFlavors).not.toHaveBeenCalled();
  });

  it("(control) reads the catalog when enabled", async () => {
    mockSettings = {
      hyperstack_api_key: "k",
      compute_vm_hyperstack_enabled: true,
    };
    mockGetFlavors.mockResolvedValue([]);
    await expect(loadHyperstackMachines()).resolves.toEqual([]);
    expect(mockGetFlavors).toHaveBeenCalled();
  });

  it("carries the /home volume price, surcharged, when known", () => {
      const machines: any[] = [];
    const catalog = hyperstackHostCatalog(machines, 0.25, 0.0001);
    const volume = catalog.entries.find((e) => e.kind === "volume_price");
    expect(volume?.payload.customer_usd_per_gb_hour).toBeCloseTo(0.000125, 10);
    expect(
      hyperstackHostCatalog(machines, 0.25).entries.some(
        (e) => e.kind === "volume_price",
      ),
    ).toBe(false);
  });
});
