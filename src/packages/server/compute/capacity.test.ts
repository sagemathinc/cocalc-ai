/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import {
  capacityAlternatives,
  capacitySuggestionText,
  gpuKey,
  gpuMemoryGb,
} from "./capacity";
import type { ProviderStockMachine } from "./providers/types";

function machine(
  overrides: Partial<ProviderStockMachine>,
): ProviderStockMachine {
  return {
    provider: "hyperstack",
    region: "NORWAY-1",
    machine_type: "m",
    cpu: 8,
    ram_gb: 32,
    gpu_type: null,
    gpu_count: 0,
    in_stock: true,
    ...overrides,
  };
}

const a4000Vm = {
  provider: "hyperstack" as const,
  region: "NORWAY-1",
  machine_type: "n3-RTX-A4000x1",
  gpu_type: "RTX-A4000",
  gpu_count: 1,
  cpu: 6,
  ram_gb: 24,
};

const catalog = [
  // the machine itself (in stock per the catalog, but it failed)
  machine({
    machine_type: "n3-RTX-A4000x1",
    gpu_type: "RTX-A4000",
    gpu_count: 1,
  }),
  // same GPU elsewhere, other provider
  machine({
    provider: "runpod",
    region: "EU-RO-1",
    machine_type: "rtx-a4000-x1",
    gpu_type: "NVIDIA RTX A4000",
    gpu_count: 1,
    gpu_memory_gb: 16,
  }),
  // more VRAM
  machine({
    region: "CANADA-1",
    machine_type: "n3-L40x1",
    gpu_type: "L40",
    gpu_count: 1,
  }),
  // less VRAM: not offered
  machine({
    provider: "runpod",
    region: "EU-RO-1",
    machine_type: "rtx-2000-ada-x1",
    gpu_type: "NVIDIA RTX 2000 Ada Generation",
    gpu_count: 1,
    gpu_memory_gb: 12,
  }),
  // out of stock: not offered
  machine({
    region: "NORWAY-1",
    machine_type: "n3-RTX-A6000x1",
    gpu_type: "RTX-A6000",
    gpu_count: 1,
    in_stock: false,
  }),
  // two GPUs: not offered for a 1-GPU VM
  machine({
    region: "CANADA-1",
    machine_type: "n3-RTX-A4000x2",
    gpu_type: "RTX-A4000",
    gpu_count: 2,
  }),
  // no GPU: not offered for a GPU VM
  machine({ machine_type: "n3-cpu" }),
];

describe("capacity alternatives", () => {
  it("normalizes GPU names across providers", () => {
    expect(gpuKey("NVIDIA RTX A4000")).toBe(gpuKey("RTX-A4000"));
    expect(gpuMemoryGb({ gpu_type: "RTX-A4000" })).toBe(16);
    expect(gpuMemoryGb({ gpu_type: "L40", gpu_memory_gb: 45 })).toBe(45);
    expect(gpuMemoryGb({ gpu_type: "unknown gpu" })).toBeUndefined();
  });

  it("a VM that can move anywhere: the same GPU first, then more VRAM; never less, out of stock, or itself", () => {
    expect(
      capacityAlternatives({
        vm: a4000Vm,
        machines: catalog,
        anywhere: true,
      }).map((m) => `${m.provider} ${m.region} ${m.machine_type}`),
    ).toEqual(["runpod EU-RO-1 rtx-a4000-x1", "hyperstack CANADA-1 n3-L40x1"]);
  });

  it("a VM tied to its region gets suggestions from there only", () => {
    expect(
      capacityAlternatives({
        vm: a4000Vm,
        machines: [
          ...catalog,
          machine({
            machine_type: "n3-RTX-A5000x1",
            gpu_type: "RTX-A5000",
            gpu_count: 1,
          }),
        ],
        anywhere: false,
      }).map((m) => m.machine_type),
    ).toEqual(["n3-RTX-A5000x1"]);
  });

  it("a CPU VM gets CPU machines at least as large", () => {
    const vm = { ...a4000Vm, gpu_type: null, gpu_count: 0, machine_type: "x" };
    expect(
      capacityAlternatives({
        vm: { ...vm, cpu: 8, ram_gb: 32 },
        machines: [
          machine({ machine_type: "small", cpu: 4, ram_gb: 16 }),
          machine({ machine_type: "big", cpu: 16, ram_gb: 64 }),
          machine({ machine_type: "same", cpu: 8, ram_gb: 32 }),
        ],
        anywhere: false,
      }).map((m) => m.machine_type),
    ).toEqual(["same", "big"]);
  });

  it("says what is in stock in one sentence, or nothing", () => {
    expect(
      capacitySuggestionText(
        capacityAlternatives({
          vm: a4000Vm,
          machines: catalog,
          anywhere: true,
        }),
      ),
    ).toBe(
      "In stock now: RunPod EU-RO-1 rtx-a4000-x1 (1× NVIDIA RTX A4000, 16 GB); Hyperstack CANADA-1 n3-L40x1 (1× L40, 48 GB).",
    );
    expect(capacitySuggestionText([])).toBe("");
  });
});
