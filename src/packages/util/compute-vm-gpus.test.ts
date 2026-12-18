/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { gpuMemoryGb, regionArea } from "./compute-vm-gpus";

describe("gpuMemoryGb", () => {
  it.each([
    // Hyperstack flavors
    ["RTX-A4000", 16],
    ["RTX-A6000", 48],
    ["L40", 48],
    ["A100-80G-PCIe", 80],
    ["H100-80G-SXM5", 80],
    ["H200-141G-SXM5", 141],
    ["RTX-PRO6000-SE", 96],
    ["B200-SXM", 180],
    // Nebius platform labels
    ["NVIDIA® L40S AMD", 48],
    ["NVIDIA® H100 NVLink", 80],
    ["NVIDIA® RTX PRO™ 6000", 96],
    ["NVIDIA® GB300 NVL72", 288],
    // RunPod names
    ["NVIDIA RTX 2000 Ada Generation", 16],
    ["NVIDIA RTX 4000 Ada Generation", 20],
    ["NVIDIA GeForce RTX 4090", 24],
    ["NVIDIA L4", 24],
    ["NVIDIA A100 80GB PCIe", 80],
    ["NVIDIA A100-SXM4-40GB", 40],
  ])("%s has %i GB", (name, gb) => {
    expect(gpuMemoryGb(name)).toBe(gb);
  });

  it("is unknown for a CPU platform or an unknown model", () => {
    expect(gpuMemoryGb("Non-GPU Intel Ice Lake")).toBeUndefined();
    expect(gpuMemoryGb(undefined)).toBeUndefined();
    expect(gpuMemoryGb("")).toBeUndefined();
    expect(gpuMemoryGb("Some Future GPU")).toBeUndefined();
  });
});

describe("regionArea", () => {
  it.each([
    ["us-central1", "north-america"],
    ["US-1", "north-america"],
    ["CANADA-1", "north-america"],
    ["CA-MTL-1", "north-america"],
    ["northamerica-northeast1", "north-america"],
    ["eu-north1", "europe"],
    ["EUR-IS-1", "europe"],
    ["EU-RO-1", "europe"],
    ["NORWAY-1", "europe"],
    ["uk-south1", "europe"],
    ["europe-west4", "europe"],
    ["me-west1", "middle-east"],
    ["asia-east1", "asia-pacific"],
    ["AP-JP-1", "asia-pacific"],
    ["australia-southeast1", "asia-pacific"],
    ["southamerica-east1", "south-america"],
    ["africa-south1", "africa"],
    ["somewhere", "other"],
  ])("%s is in %s", (region, area) => {
    expect(regionArea(region)).toBe(area);
  });
});
