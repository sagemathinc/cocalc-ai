/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A stopped VM whose /home is in cloud storage can move to another provider
// that offers cloud /home on the site (RunPod <-> Hyperstack), through the
// real setVmMachineType entry point. Everything of the old provider is
// dropped from the row; everything provider-neutral is kept.

const STOP = "stop after the write";
const updateComputeVm = jest.fn(async (..._a: any[]) => {
  throw new Error(STOP);
});
const appendComputeEvent = jest.fn(async (..._a: any[]) => undefined);
const enqueueComputeWork = jest.fn(async (..._a: any[]) => "work-1");
const admission = jest.fn(async (..._a: any[]) => undefined);
let ownedVm: any;
let cloudHomeConfigured = true;

jest.mock("@cocalc/server/compute/providers/hyperstack-catalog", () => ({
  ...jest.requireActual("@cocalc/server/compute/providers/hyperstack-catalog"),
  loadHyperstackMachines: async () => [
    {
      name: "n3-RTX-A6000x1",
      region: "CANADA-1",
      cpu: 28,
      ram_gb: 58,
      gpu_type: "RTX-A6000",
      gpu_count: 1,
      disk_gb: 100,
      ephemeral_gb: 750,
      in_stock: true,
    },
  ],
}));
jest.mock("@cocalc/server/compute/providers/runpod-catalog", () => ({
  ...jest.requireActual("@cocalc/server/compute/providers/runpod-catalog"),
  loadRunpodMachines: async () => [
    {
      name: "l4-x1",
      region: "US-TX-3",
      cpu: 12,
      ram_gb: 50,
      gpu_type: "L4",
      gpu_count: 1,
      disk_gb: 40,
      in_stock: true,
      runpod: { gpu_id: "NVIDIA L4", gpu_count: 1 },
    },
  ],
}));
const nebiusMachines = [
  {
    name: "1gpu-16vcpu-200gb",
    platform: "gpu-h100-sxm",
    platform_label: "H100",
    regions: ["eu-north1"],
    vcpus: 16,
    memory_gib: 200,
    gpus: 1,
    gpu_label: "H100",
  },
  {
    name: "1gpu-16vcpu-200gb",
    platform: "gpu-h200-sxm",
    platform_label: "H200",
    regions: ["eu-north1"],
    vcpus: 16,
    memory_gib: 200,
    gpus: 1,
    gpu_label: "H200",
  },
  {
    name: "8vcpu-32gb",
    platform: "cpu-d3",
    platform_label: "CPU",
    regions: ["eu-north1", "us-central1"],
    vcpus: 8,
    memory_gib: 32,
    gpus: 0,
  },
];
jest.mock("@cocalc/server/cloud/providers", () => ({
  ...jest.requireActual("@cocalc/server/cloud/providers"),
  loadNebiusInstanceTypes: async () => nebiusMachines,
}));
jest.mock("@cocalc/server/cloud/host-util", () => ({
  ...jest.requireActual("@cocalc/server/cloud/host-util"),
  getNebiusMinimumBootDiskGb: async () => 40,
}));
jest.mock("@cocalc/server/compute/cloud-home/config", () => ({
  ...jest.requireActual("@cocalc/server/compute/cloud-home/config"),
  getCloudHomeConfig: async () =>
    cloudHomeConfigured ? { bucket: "test" } : undefined,
}));
jest.mock("node:fs/promises", () => ({
  ...jest.requireActual("node:fs/promises"),
  access: async () => undefined,
}));
jest.mock("@cocalc/server/compute/config", () => ({
  ...jest.requireActual("@cocalc/server/compute/config"),
  getComputeVmConfig: async () => ({
    max_ttl_minutes: 1440,
    max_boot_disk_gb: 1000,
    max_active_per_account: 10,
    max_active_total: 100,
    environment: "test",
    staging_legacy_provider: false,
  }),
}));
jest.mock("@cocalc/server/project-host/admission", () => ({
  ...jest.requireActual("@cocalc/server/project-host/admission"),
  assertDedicatedHostAdmissionForAccount: (...a: any[]) => admission(...a),
}));
jest.mock("@cocalc/server/accounts/is-admin", () => ({
  __esModule: true,
  default: async () => false,
}));
jest.mock("@cocalc/server/compute/owner-resource-mutation", () => ({
  ...jest.requireActual("@cocalc/server/compute/owner-resource-mutation"),
  routeComputeOwnerMutation: async () => undefined,
  requireComputeOwnerFreshAuth: async () => undefined,
}));
// (every provider's switch on; a test may turn one off)
const mockSettings: Record<string, unknown> = {
  compute_vm_gcp_enabled: true,
  project_hosts_nebius_enabled: true,
  compute_vm_hyperstack_enabled: true,
  compute_vm_runpod_enabled: true,
};
jest.mock("@cocalc/database/settings/server-settings", () => ({
  getServerSettings: async () => ({ ...mockSettings }),
}));
jest.mock("@cocalc/database/pool", () => ({
  __esModule: true,
  default: () => ({ query: async () => ({ rows: [{ count: "0" }] }) }),
}));
jest.mock("@cocalc/server/project-host/spend", () => ({
  ...jest.requireActual("@cocalc/server/project-host/spend"),
  estimateDedicatedHostRate: async (input: any) => {
    // the boot disk is priced too: a larger one costs more while running
    const usd =
      input.provider === "nebius"
        ? (2 + Number(input.disk_gb ?? 0) / 1000).toFixed(6)
        : input.provider === "hyperstack"
          ? "1.100000"
          : "0.440000";
    return {
      hourly_cost_usd: usd,
      pricing_snapshot: {
        version: 1,
        billing_state: input.billing_state,
        hourly_cost_usd: usd,
        components: [
          {
            key: "gpu",
            label: input.provider,
            hourly_cost_usd: usd,
            billing_states: ["running"],
          },
        ],
        configuration: {},
      },
    };
  },
}));
jest.mock("@cocalc/server/compute/db", () => ({
  ...jest.requireActual("@cocalc/server/compute/db"),
  updateComputeVm: (...a: any[]) => updateComputeVm(...a),
  resolveOwnedComputeVm: async () => ownedVm,
  appendComputeEvent: (...a: any[]) => appendComputeEvent(...a),
  enqueueComputeWork: (...a: any[]) => enqueueComputeWork(...a),
}));

// the transactional commit (compute/vm-move-start.concurrency.test.ts) as
// the plain write and enqueue it makes
jest.mock("@cocalc/server/compute/scheduled-stop", () => ({
  ...jest.requireActual("@cocalc/server/compute/scheduled-stop"),
  commitStoppedVmChange: async ({ vm, updates, work }: any) => {
    const next = await updateComputeVm(vm.id, updates);
    if (work) await enqueueComputeWork({ resource_id: vm.id, ...work });
    return next;
  },
}));

import { setVmMachineType } from "./compute";

const ACCOUNT = "22222222-2222-4222-8222-222222222222";
const VM_ID = "11111111-1111-4111-8111-111111111111";

const CLOUD_HOME = { temporary_home: true, cloud_home: true };

function stoppedVm(overrides: any = {}) {
  return {
    id: VM_ID,
    name: "gpu-box",
    owner_account_id: ACCOUNT,
    project_id: null,
    provider: "runpod",
    region: "EU-RO-1",
    zone: null,
    machine_type: "rtx-a4000-x1",
    architecture: "x86_64",
    provider_spec: { runpod: { gpu_id: "NVIDIA RTX A4000", gpu_count: 1 } },
    cpu: 8,
    ram_gb: 31,
    gpu_type: "RTX A4000",
    gpu_count: 1,
    boot_disk_gb: 40,
    boot_disk_id: "cocalc-test-vm-111111111111411181111111-boot",
    home_volume_id: null,
    provider_instance_id: "podabc123",
    public_ip: null,
    public_ssh_port: null,
    public_hostname: "vm-1.example",
    operating_system: "linux",
    operating_system_version: "ubuntu-24.04",
    funding_mode: "account-prepaid",
    state: "stopped",
    desired_state: "stopped",
    desired_pricing_model: "on_demand",
    effective_pricing_model: "on_demand",
    expires_at: null,
    error: "No capacity for rtx-a4000-x1 in EU-RO-1",
    metadata: {
      ...CLOUD_HOME,
      provider_instance_name: "cocalc-test-vm-111111111111411181111111",
      ssh_public_keys: ["ssh-ed25519 AAAA owner"],
      project_ssh_public_keys: [],
      configure_project_ssh: false,
      runtime: { private_ip: "10.0.0.2", diskIds: { boot: "old" } },
      provider_observation: {
        state: "stopped",
        incomplete_stop_attempts: 0,
      },
      provision_failures: { count: 2 },
      billing: {
        funding_mode: "account-prepaid",
        enforcement: { state: "ok" },
      },
    },
    ...overrides,
  };
}

const request = (overrides: any = {}) =>
  ({
    account_id: ACCOUNT,
    id_or_name: VM_ID,
    machine_type: "n3-RTX-A6000x1",
    region: "CANADA-1",
    provider: "hyperstack",
    idempotency_key: "move-1",
    ...overrides,
  }) as any;

describe("a stopped cloud /home VM moving to another provider", () => {
  beforeEach(() => {
    updateComputeVm.mockClear();
    appendComputeEvent.mockClear();
    admission.mockClear();
    cloudHomeConfigured = true;
  });

  it("RunPod -> Hyperstack: the new provider's machine, and nothing of RunPod", async () => {
    ownedVm = stoppedVm();
    await expect(setVmMachineType(request())).rejects.toThrow(STOP);
    expect(updateComputeVm).toHaveBeenCalledTimes(1);
    const [id, patch] = updateComputeVm.mock.calls[0] as any;
    expect(id).toBe(VM_ID);
    expect(patch).toMatchObject({
      provider: "hyperstack",
      region: "CANADA-1",
      zone: null,
      machine_type: "n3-RTX-A6000x1",
      cpu: 28,
      ram_gb: 58,
      gpu_type: "RTX-A6000",
      gpu_count: 1,
      // Hyperstack's boot disk is the flavor's
      boot_disk_gb: 100,
      provider_spec: {
        ephemeral_gb: 750,
        operating_system: "linux",
        operating_system_version: "ubuntu-24.04",
      },
      public_ip: null,
      public_ssh_port: null,
      public_address_id: null,
      observed_bootstrap_revision: null,
      error: null,
      on_demand_hourly_price: "1.100000",
    });
    expect(patch.provider_spec.runpod).toBeUndefined();
    // named again within Hyperstack's name limit; the id is the name until
    // Hyperstack creates the first instance
    expect(patch.provider_instance_id).toBe(
      patch.metadata.provider_instance_name,
    );
    expect(patch.provider_instance_id.length).toBeLessThanOrEqual(50);
    expect(patch.provider_instance_id).not.toBe("podabc123");
    expect(patch.boot_disk_id).toBe(`${patch.provider_instance_id}-boot`);
    // the old provider's instance state is gone
    expect(patch.metadata.runtime).toBeUndefined();
    expect(patch.metadata.provider_observation).toBeUndefined();
    expect(patch.metadata.provision_failures).toBeUndefined();
    // provider-neutral state is kept
    expect(patch.metadata).toMatchObject({
      ...CLOUD_HOME,
      ssh_public_keys: ["ssh-ed25519 AAAA owner"],
      configure_project_ssh: false,
      machine: { cpu: 28, ram_gb: 58 },
    });
    expect(patch.metadata.billing).toMatchObject({
      funding_mode: "account-prepaid",
      enforcement: { state: "ok" },
      spot_supported: false,
    });
    expect(
      patch.metadata.billing.running_rates.on_demand.pricing_snapshot
        .components[0].label,
    ).toBe("hyperstack");
    // admission is checked for the new provider
    expect(admission).toHaveBeenCalledWith(
      expect.objectContaining({ machine_cloud: "hyperstack" }),
    );
  });

  it("Hyperstack -> RunPod", async () => {
    ownedVm = stoppedVm({
      provider: "hyperstack",
      region: "CANADA-1",
      machine_type: "n3-RTX-A6000x1",
      provider_spec: { ephemeral_gb: 750 },
      provider_instance_id: "424242",
      boot_disk_gb: 100,
    });
    await expect(
      setVmMachineType(
        request({
          provider: "runpod",
          region: "US-TX-3",
          machine_type: "l4-x1",
        }),
      ),
    ).rejects.toThrow(STOP);
    const patch = (updateComputeVm.mock.calls[0] as any)[1];
    expect(patch).toMatchObject({
      provider: "runpod",
      region: "US-TX-3",
      zone: null,
      machine_type: "l4-x1",
      boot_disk_gb: 40,
      provider_spec: { runpod: { gpu_id: "NVIDIA L4", gpu_count: 1 } },
      on_demand_hourly_price: "0.440000",
    });
    expect(patch.provider_spec.ephemeral_gb).toBeUndefined();
    expect(patch.provider_instance_id).not.toBe("424242");
    expect(patch.provider_instance_id).toBe(
      patch.metadata.provider_instance_name,
    );
    expect(patch.metadata.runtime).toBeUndefined();
  });

  it("records the move in the VM's event log", async () => {
    ownedVm = stoppedVm();
    updateComputeVm.mockImplementationOnce(async (_id: string, patch: any) => ({
      ...ownedVm,
      ...patch,
    }));
    await setVmMachineType(request()).catch(() => undefined);
    expect(appendComputeEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "machine-type-change",
        details: expect.objectContaining({
          from: "rtx-a4000-x1",
          to: "n3-RTX-A6000x1",
          from_region: "EU-RO-1",
          to_region: "CANADA-1",
          from_provider: "runpod",
          to_provider: "hyperstack",
        }),
      }),
    );
  });

  it("is refused for a running VM", async () => {
    ownedVm = stoppedVm({ state: "running", desired_state: "running" });
    await expect(setVmMachineType(request())).rejects.toThrow(
      "stop the VM before changing its machine type",
    );
    ownedVm = stoppedVm({ desired_state: "running" });
    await expect(setVmMachineType(request())).rejects.toThrow(
      "stop the VM before changing its machine type",
    );
    expect(updateComputeVm).not.toHaveBeenCalled();
  });

  it("is refused for a VM with a /home volume", async () => {
    ownedVm = stoppedVm({ home_volume_id: "vol-1" });
    await expect(setVmMachineType(request())).rejects.toThrow(
      "only a VM whose /home is in cloud storage can move to another provider",
    );
    expect(updateComputeVm).not.toHaveBeenCalled();
  });

  it("is refused for a VM without cloud /home", async () => {
    ownedVm = stoppedVm({ metadata: { temporary_home: true } });
    await expect(setVmMachineType(request())).rejects.toThrow(
      "only a VM whose /home is in cloud storage can move to another provider",
    );
    expect(updateComputeVm).not.toHaveBeenCalled();
  });

  it("is refused to or from a provider without cloud /home", async () => {
    ownedVm = stoppedVm();
    await expect(
      setVmMachineType(request({ provider: "gcp", region: "us-east1" })),
    ).rejects.toThrow(/cloud \/home isn't available for GCP VMs/);
    // a Nebius VM whose /home is on its kept boot disk
    ownedVm = stoppedVm({
      provider: "nebius",
      region: "eu-north1",
      metadata: { provider_instance_name: "cocalc-test-vm-1" },
    });
    await expect(setVmMachineType(request())).rejects.toThrow(
      "only a VM whose /home is in cloud storage can move to another provider",
    );
    expect(updateComputeVm).not.toHaveBeenCalled();
  });

  it("is refused when the site has no cloud /home", async () => {
    cloudHomeConfigured = false;
    ownedVm = stoppedVm();
    await expect(setVmMachineType(request())).rejects.toThrow(
      "cloud /home isn't available on this site",
    );
    expect(updateComputeVm).not.toHaveBeenCalled();
  });

  it("is refused to a provider whose switch is off, whatever its API key", async () => {
    ownedVm = stoppedVm();
    mockSettings.compute_vm_hyperstack_enabled = false;
    try {
      await expect(setVmMachineType(request())).rejects.toThrow(
        "Hyperstack VMs are turned off on this site",
      );
      expect(updateComputeVm).not.toHaveBeenCalled();
    } finally {
      mockSettings.compute_vm_hyperstack_enabled = true;
    }
  });

  it("is refused for an unknown provider", async () => {
    ownedVm = stoppedVm();
    await expect(
      setVmMachineType(request({ provider: "aws" })),
    ).rejects.toThrow("unknown managed compute provider 'aws'");
  });

  it("needs the machine in the new provider's region", async () => {
    ownedVm = stoppedVm();
    await expect(
      setVmMachineType(request({ machine_type: "l4-x1" })),
    ).rejects.toThrow("machine 'l4-x1' is not available in CANADA-1");
    expect(updateComputeVm).not.toHaveBeenCalled();
  });

  it("(control) a machine change on the same provider keeps the instance name", async () => {
    ownedVm = stoppedVm();
    await expect(
      setVmMachineType(
        request({
          provider: "runpod",
          region: "US-TX-3",
          machine_type: "l4-x1",
        }),
      ),
    ).rejects.toThrow(STOP);
    const patch = (updateComputeVm.mock.calls[0] as any)[1];
    expect(patch.provider).toBeUndefined();
    expect(patch.provider_instance_id).toBeUndefined();
    expect(patch.boot_disk_id).toBeUndefined();
    expect(patch.metadata.runtime).toEqual(ownedVm.metadata.runtime);
    expect(admission).not.toHaveBeenCalled();
  });
});

describe("a stopped cloud /home VM moving into and out of Nebius", () => {
  beforeEach(() => {
    updateComputeVm.mockClear();
    appendComputeEvent.mockClear();
    cloudHomeConfigured = true;
  });

  const nebiusVm = (overrides: any = {}) =>
    stoppedVm({
      provider: "nebius",
      region: "eu-north1",
      machine_type: "1gpu-16vcpu-200gb",
      provider_spec: {
        platform: "gpu-h100-sxm",
        platform_label: "H100",
        allowed_for_preemptibles: true,
      },
      gpu_type: "H100",
      boot_disk_gb: 100,
      provider_instance_id: "computeinstance-e00abc",
      metadata: {
        ...stoppedVm().metadata,
        runtime: {
          diskIds: { boot: "computedisk-e00old" },
          spot_pricing_policy_id: "policy-1",
        },
        billing: {
          funding_mode: "account-prepaid",
          enforcement: { state: "ok" },
          nebius_spot: { max_price_per_gpu_hour: "2.000000" },
        },
      },
      ...overrides,
    });

  it("RunPod -> Nebius: a provisional instance id, the chosen platform, a generous boot disk", async () => {
    ownedVm = stoppedVm();
    await expect(
      setVmMachineType(
        request({
          provider: "nebius",
          region: "eu-north1",
          machine_type: "1gpu-16vcpu-200gb",
          provider_platform: "gpu-h200-sxm",
        }),
      ),
    ).rejects.toThrow(STOP);
    const patch = (updateComputeVm.mock.calls[0] as any)[1];
    expect(patch).toMatchObject({
      provider: "nebius",
      region: "eu-north1",
      machine_type: "1gpu-16vcpu-200gb",
      gpu_count: 1,
      // RunPod's container disk was the machine's: Nebius gets the default
      boot_disk_gb: 100,
      provider_spec: { platform: "gpu-h200-sxm" },
      public_address_id: null,
    });
    expect(patch.provider_spec.runpod).toBeUndefined();
    // provisional until Nebius assigns an id (providerInstanceIdIsProvisional)
    expect(patch.provider_instance_id).toBe(
      patch.metadata.provider_instance_name,
    );
    expect(patch.metadata.runtime).toBeUndefined();
    // the stopped VM keeps no boot disk: it costs nothing as a VM
    expect(Number(patch.metadata.billing.stopped_rate.hourly_cost_usd)).toBe(0);
  });

  it("an ambiguous Nebius preset needs its platform", async () => {
    ownedVm = stoppedVm();
    await expect(
      setVmMachineType(
        request({
          provider: "nebius",
          region: "eu-north1",
          machine_type: "1gpu-16vcpu-200gb",
        }),
      ),
    ).rejects.toThrow("specify its provider platform");
  });

  it("Nebius -> Hyperstack: nothing of Nebius is kept", async () => {
    ownedVm = nebiusVm();
    await expect(setVmMachineType(request())).rejects.toThrow(STOP);
    const patch = (updateComputeVm.mock.calls[0] as any)[1];
    expect(patch).toMatchObject({
      provider: "hyperstack",
      region: "CANADA-1",
      boot_disk_gb: 100,
    });
    expect(patch.provider_spec.platform).toBeUndefined();
    expect(patch.provider_spec.platform_label).toBeUndefined();
    expect(patch.provider_instance_id).not.toBe("computeinstance-e00abc");
    // the boot disk id and Spot policy were in the runtime
    expect(patch.metadata.runtime).toBeUndefined();
    expect(patch.metadata.billing.nebius_spot).toBeUndefined();
  });

  it("within Nebius: any GPU configuration, platform and size", async () => {
    ownedVm = nebiusVm();
    await expect(
      setVmMachineType(
        request({
          provider: undefined,
          region: undefined,
          machine_type: "8vcpu-32gb",
          boot_disk_gb: 250,
        }),
      ),
    ).rejects.toThrow(STOP);
    const patch = (updateComputeVm.mock.calls[0] as any)[1];
    expect(patch).toMatchObject({
      machine_type: "8vcpu-32gb",
      gpu_count: 0,
      boot_disk_gb: 250,
      provider_spec: { platform: "cpu-d3" },
    });
    // the running rate includes the larger disk
    expect(
      Number(patch.metadata.billing.running_rates.on_demand.hourly_cost_usd),
    ).toBeCloseTo(2.25, 6);
    expect(Number(patch.metadata.billing.stopped_rate.hourly_cost_usd)).toBe(0);
  });

  it("only the same machine with another boot disk size is a change", async () => {
    ownedVm = nebiusVm();
    await expect(
      setVmMachineType(
        request({
          provider: undefined,
          region: undefined,
          machine_type: "1gpu-16vcpu-200gb",
          boot_disk_gb: 60,
        }),
      ),
    ).rejects.toThrow(STOP);
    expect((updateComputeVm.mock.calls[0] as any)[1]).toMatchObject({
      boot_disk_gb: 60,
      provider_spec: { platform: "gpu-h100-sxm" },
    });
  });

  it("validates the boot disk size", async () => {
    ownedVm = nebiusVm();
    for (const boot_disk_gb of [10, 5000, 40.5]) {
      await expect(
        setVmMachineType(
          request({
            provider: undefined,
            region: undefined,
            machine_type: "1gpu-16vcpu-200gb",
            boot_disk_gb,
          }),
        ),
      ).rejects.toThrow("boot_disk_gb must be an integer from 40 to 1000");
    }
    expect(updateComputeVm).not.toHaveBeenCalled();
  });

  it("(control) a Nebius VM with /home on its kept boot disk: same GPU, no size change", async () => {
    ownedVm = nebiusVm({
      metadata: { ...nebiusVm().metadata, cloud_home: undefined },
    });
    await expect(
      setVmMachineType(
        request({
          provider: undefined,
          region: undefined,
          machine_type: "8vcpu-32gb",
        }),
      ),
      // it stays on its platform, as before
    ).rejects.toThrow("machine '8vcpu-32gb' is not available in eu-north1");
    await expect(
      setVmMachineType(
        request({
          provider: undefined,
          region: undefined,
          machine_type: "1gpu-16vcpu-200gb",
          boot_disk_gb: 200,
        }),
      ),
    ).rejects.toThrow("boot disk size can't be changed");
    await expect(
      setVmMachineType(
        request({
          provider: undefined,
          region: undefined,
          machine_type: "1gpu-16vcpu-200gb",
          provider_platform: "gpu-h200-sxm",
        }),
      ),
    ).rejects.toThrow("can choose its provider platform");
    expect(updateComputeVm).not.toHaveBeenCalled();
  });
});

// A stopped cloud /home VM on Nebius has no boot disk, but as a defense a
// move away from a Nebius region deletes anything of the VM's name left
// there, by durable work the move does not wait for.
describe("what a cloud /home VM leaves where it was", () => {
  const writeRow = () =>
    updateComputeVm.mockImplementationOnce(async (_id: string, patch: any) => ({
      ...ownedVm,
      ...patch,
    }));
  const nebius = (overrides: any = {}) =>
    stoppedVm({
      provider: "nebius",
      region: "eu-north1",
      machine_type: "8vcpu-32gb",
      provider_spec: { platform: "cpu-d3", platform_label: "CPU" },
      gpu_type: null,
      gpu_count: 0,
      cpu: 8,
      ram_gb: 32,
      boot_disk_gb: 100,
      boot_disk_id: "cocalc-test-vm-1-boot",
      provider_instance_id: "computeinstance-e00abc",
      metadata: {
        ...CLOUD_HOME,
        provider_instance_name: "cocalc-test-vm-1",
        runtime: { diskIds: { boot: "computedisk-e00leak" } },
      },
      ...overrides,
    });

  beforeEach(() => {
    updateComputeVm.mockClear();
    enqueueComputeWork.mockClear();
    cloudHomeConfigured = true;
  });

  it("a Nebius region move records the old region's cleanup and enqueues it", async () => {
    ownedVm = nebius();
    writeRow();
    await setVmMachineType(
      request({
        provider: undefined,
        region: "us-central1",
        machine_type: "8vcpu-32gb",
      }),
    ).catch(() => undefined);
    const patch = (updateComputeVm.mock.calls[0] as any)[1];
    expect(patch.region).toBe("us-central1");
    expect(patch.metadata.old_location_cleanup).toEqual({
      provider: "nebius",
      region: "eu-north1",
      instance_id: "computeinstance-e00abc",
      instance_name: "cocalc-test-vm-1",
      boot_disk_name: "cocalc-test-vm-1-boot",
      boot_disk_provider_id: "computedisk-e00leak",
    });
    // the old region's disk id means nothing in the new region
    expect(patch.metadata.runtime.diskIds.boot).toBeUndefined();
    expect(enqueueComputeWork).toHaveBeenCalledWith(
      expect.objectContaining({
        resource_id: VM_ID,
        action: "cleanup_old_location",
      }),
    );
  });

  it("Nebius -> Hyperstack does too", async () => {
    ownedVm = nebius();
    writeRow();
    await setVmMachineType(request()).catch(() => undefined);
    const patch = (updateComputeVm.mock.calls[0] as any)[1];
    expect(patch.provider).toBe("hyperstack");
    expect(patch.metadata.old_location_cleanup).toMatchObject({
      provider: "nebius",
      region: "eu-north1",
      boot_disk_name: "cocalc-test-vm-1-boot",
    });
    expect(enqueueComputeWork).toHaveBeenCalledTimes(1);
  });

  it("another move waits until that cleanup is done", async () => {
    ownedVm = nebius({
      metadata: {
        ...nebius().metadata,
        old_location_cleanup: { provider: "nebius", region: "us-central1" },
      },
    });
    await expect(setVmMachineType(request())).rejects.toThrow(
      "previous location (nebius us-central1) is still being cleaned up",
    );
    expect(updateComputeVm).not.toHaveBeenCalled();
    // its work is queued again, in case it was lost
    expect(enqueueComputeWork).toHaveBeenCalledWith(
      expect.objectContaining({ action: "cleanup_old_location" }),
    );
    enqueueComputeWork.mockClear();
    // a machine change in place is not a move
    writeRow();
    await setVmMachineType(
      request({
        provider: undefined,
        region: undefined,
        machine_type: "1gpu-16vcpu-200gb",
        provider_platform: "gpu-h100-sxm",
      }),
    ).catch(() => undefined);
    expect(updateComputeVm).toHaveBeenCalledTimes(1);
    expect(enqueueComputeWork).not.toHaveBeenCalled();
  });

  it("(control) RunPod and Hyperstack keep nothing anywhere: no cleanup", async () => {
    ownedVm = stoppedVm();
    writeRow();
    await setVmMachineType(request()).catch(() => undefined);
    const patch = (updateComputeVm.mock.calls[0] as any)[1];
    expect(patch.metadata.old_location_cleanup).toBeUndefined();
    expect(enqueueComputeWork).not.toHaveBeenCalled();
  });
});
