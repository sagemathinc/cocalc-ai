/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import {
  runpodComputeVmUi,
  runpodMachineSpecs,
  runpodMachineTitle,
  runpodStockLabel,
  type RunpodCatalogMachine,
} from "./runpod";

const machine = (
  over: Partial<RunpodCatalogMachine>,
): RunpodCatalogMachine => ({
  name: "rtx-a4000-x1",
  region: "EU-RO-1",
  cpu: 8,
  ram_gb: 31,
  disk_gb: 40,
  gpu_type: "RTX A4000",
  gpu_count: 1,
  gpu_memory_gb: 16,
  stock: "LOW",
  in_stock: true,
  customer_usd_per_hour: 0.26,
  ...over,
});

const hostCatalog: any = {
  provider: "runpod",
  entries: [
    { kind: "regions", scope: "global", payload: [{ name: "EU-RO-1" }] },
    {
      kind: "machines",
      scope: "global",
      payload: [
        machine({
          name: "cpu3c-8vcpu",
          gpu_count: 0,
          gpu_type: null,
          cpu: 8,
          ram_gb: 16,
          customer_usd_per_hour: 0.33,
        }),
        machine({
          name: "rtx-a5000-x1",
          gpu_type: "RTX A5000",
          customer_usd_per_hour: 0.28,
        }),
        machine({}),
        machine({
          name: "rtx-2000-x1",
          gpu_type: "RTX 2000 Ada",
          customer_usd_per_hour: 0.2,
          stock: "NONE",
          in_stock: false,
        }),
      ],
    },
    {
      kind: "volume_price",
      scope: "global",
      payload: { customer_usd_per_gb_hour: 0.0001 },
    },
  ],
};

describe("RunPod in the VM dialogs", () => {
  it("describes a machine by its GPUs (or vCPUs) and RunPod's availability", () => {
    expect(runpodMachineTitle(machine({}))).toBe("1× RTX A4000 (16 GB)");
    expect(
      runpodMachineTitle(machine({ gpu_count: 0, gpu_type: null, cpu: 8 })),
    ).toBe("8 vCPU (CPU only)");
    expect(runpodMachineSpecs(machine({}))).toBe(
      "8 vCPU · 31 GB RAM · 40 GB scratch disk · low availability",
    );
    expect(runpodStockLabel(machine({ stock: "NONE", in_stock: false }))).toBe(
      "none available",
    );
  });

  it("preselects the cheapest single GPU that is available", () => {
    const placement = runpodComputeVmUi.defaultPlacement!({
      catalog: { defaults: { region: "", machine_type: "" } } as any,
      hostCatalog,
    } as any);
    expect(placement).toMatchObject({
      region: "EU-RO-1",
      machine_type: "rtx-a4000-x1",
      gpu_count: 1,
      pricing_model: "on_demand",
    });
  });

  it("prices the /home volume running or stopped", () => {
    const estimate = runpodComputeVmUi.persistentDiskPriceEstimate!(
      hostCatalog,
      { disk_gb: 100 } as any,
    );
    expect(estimate?.usd_per_hour).toBeCloseTo(0.01);
    expect(estimate?.line_items[0].billing_states).toEqual([
      "running",
      "stopped",
    ]);
  });
});
