/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A managed GCP VM's boot disk must outlive its instance: stopped billing
// treats an accepted create as evidence of a boot disk even when the
// instance is later missing, so the spec handed to the GCP cloud layer must
// ask for a persistent boot disk (cloud/gcp.ts then sets autoDelete: false,
// which cloud/test/gcp.test.ts pins).

jest.mock("@cocalc/server/cloud/host-util", () => ({
  getGcpAcceleratorImage: jest.fn(async () => ({
    project: "deeplearning-platform-release",
    family: "common-cu128-ubuntu-2404",
  })),
}));

import { specFor } from "./provider";
import { gcpComputeProviderAdapter } from "./providers/gcp";
import type { ComputeVmRow } from "./types";

function gcpVm(overrides: Partial<ComputeVmRow> = {}): ComputeVmRow {
  return {
    id: "11111111-2222-4333-8444-555555555555",
    owner_account_id: "66666666-7777-4888-8999-000000000000",
    provider: "gcp",
    provider_instance_id: "cocalc-vm-1",
    region: "us-central1",
    zone: "us-central1-a",
    machine_type: "n2-standard-4",
    cpu: 4,
    ram_gb: 16,
    boot_disk_gb: 50,
    boot_disk_id: "cocalc-vm-1-boot",
    gpu_type: null,
    gpu_count: 0,
    operating_system: "linux",
    architecture: "x86_64",
    effective_pricing_model: "on_demand",
    ssh_user: "user",
    ssh_public_key: "ssh-ed25519 AAAA test",
    metadata: {},
    provider_spec: {},
    ...overrides,
  } as unknown as ComputeVmRow;
}

const config = {
  gcp_network_tag: "cocalc-managed",
  environment: "test",
} as any;

async function managedGcpSpec(vm: ComputeVmRow) {
  const managed = specFor(vm, config, undefined);
  return await gcpComputeProviderAdapter.resolveSpec(
    vm,
    managed,
    vm.effective_pricing_model,
    undefined,
  );
}

describe("managed GCP VMs keep their boot disk when the instance is deleted", () => {
  it.each([
    ["Linux", gcpVm()],
    ["Windows", gcpVm({ operating_system: "windows" } as any)],
    [
      "GPU",
      gcpVm({
        machine_type: "g2-standard-8",
        cpu: 8,
        ram_gb: 32,
        gpu_type: "nvidia-l4",
        gpu_count: 1,
      } as any),
    ],
  ])("%s: the resolved spec asks for a persistent boot disk", async (_, vm) => {
    const spec = await managedGcpSpec(vm);
    expect(spec.metadata?.persistent_boot_disk).toBe(true);
    expect(spec.metadata?.boot_disk_name).toBe("cocalc-vm-1-boot");
  });

  it("a per-VM provider spec can't turn the persistent boot disk off", async () => {
    const spec = await managedGcpSpec(
      gcpVm({ provider_spec: { persistent_boot_disk: false } } as any),
    );
    expect(spec.metadata?.persistent_boot_disk).toBe(true);
  });
});
