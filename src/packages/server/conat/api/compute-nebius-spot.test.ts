/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Nebius Spot max-price mode (#684) through the real compute API entry
// points, with NEBIUS_SPOT_OFFERED on: what gets billed is the live-quoted
// cap, and course-sponsored compute never gets Spot.

const STOP = "stop after the write";
const insertComputeVm = jest.fn(async () => {
  throw new Error(STOP);
});
const updateComputeVm = jest.fn(async () => {
  throw new Error(STOP);
});
let ownedVm: any;
// the VM as the locked write finds it (when unset, as it was read)
let lockedVm: any;
const quote = jest.fn(async () => ({
  region: "eu-north1",
  platform: "gpu-h100-sxm",
  price_per_gpu_hour: "2.000",
  quoted_at: "2026-11-06T00:00:00.000Z",
}));

// Capability overrides for the change-mode tests below; empty for the rest,
// which therefore check today's Nebius behaviour.
let capabilityOverrides: Record<string, unknown> = {};
let maxBootDiskGb = 1000;
let mockMachineGpus = 1;
let mockOwnedVolume: any;
let mockRetention = true;
jest.mock("@cocalc/util/compute-vm-providers", () => {
  const actual = jest.requireActual("@cocalc/util/compute-vm-providers");
  return {
    ...actual,
    getManagedComputeProviderCapabilities: (id: any) => ({
      ...actual.getManagedComputeProviderCapabilities(id),
      ...capabilityOverrides,
    }),
  };
});
jest.mock("@cocalc/util/consts/nebius-spot", () => ({
  ...jest.requireActual("@cocalc/util/consts/nebius-spot"),
  NEBIUS_SPOT_OFFERED: true,
  assertNebiusSpotOffered: () => undefined,
}));
jest.mock("@cocalc/server/compute/placement", () => ({
  ...jest.requireActual("@cocalc/server/compute/placement"),
  computeMachineSupportsSpot: () => true,
  selectNebiusComputeMachine: () => ({
    name: "1gpu-16vcpu-200gb",
    platform: "gpu-h100-sxm",
    platform_label: "H100",
    vcpus: 16,
    memory_gib: 200,
    gpus: mockMachineGpus,
    gpu_label: "h100",
    allowed_for_preemptibles: true,
  }),
}));
jest.mock("@cocalc/server/cloud/providers", () => ({
  ...jest.requireActual("@cocalc/server/cloud/providers"),
  loadNebiusInstanceTypes: async () => [],
}));
jest.mock("@cocalc/server/cloud/host-util", () => ({
  ...jest.requireActual("@cocalc/server/cloud/host-util"),
  getNebiusMinimumBootDiskGb: async () => 20,
}));
jest.mock("@cocalc/server/compute/volume-placement", () => ({
  ...jest.requireActual("@cocalc/server/compute/volume-placement"),
  routeVmToHomeVolume: async () => undefined,
}));
jest.mock("@cocalc/server/compute/funding/vm-funding", () => ({
  ...jest.requireActual("@cocalc/server/compute/funding/vm-funding"),
  requireSponsoredVmAdmission: async () => undefined,
  normalizeVmFundingSource: (source: any) => source ?? undefined,
}));
jest.mock("@cocalc/server/compute/config", () => ({
  ...jest.requireActual("@cocalc/server/compute/config"),
  getComputeVmConfig: async () => ({
    max_ttl_minutes: 1440,
    max_boot_disk_gb: maxBootDiskGb,
    max_active_per_account: 10,
    max_active_total: 100,
    environment: "test",
    staging_legacy_provider: false,
  }),
  requireComputeVmCreateAllowed: () => undefined,
  requireComputeVmStartAllowed: () => undefined,
}));
jest.mock("@cocalc/server/project-host/admission", () => ({
  ...jest.requireActual("@cocalc/server/project-host/admission"),
  assertDedicatedHostAdmissionForAccount: async () => undefined,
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
jest.mock("@cocalc/database/settings/server-settings", () => ({
  getServerSettings: async () => ({
    project_hosts_nebius_surcharge_percent: 10,
    nebius_spot_headroom_percent: 20,
    compute_vm_course_retention_enabled: mockRetention
      ? "yes 00000000-0000-4000-8000-000000000001"
      : "no",
  }),
}));
jest.mock("@cocalc/database/pool", () => ({
  __esModule: true,
  default: () => ({ query: async () => ({ rows: [{ count: "0" }] }) }),
}));
jest.mock("@cocalc/server/project-host/spend", () => ({
  ...jest.requireActual("@cocalc/server/project-host/spend"),
  // GPU instance: on-demand $4.50/GPU-h; spot = the cap given, or the
  // daily catalog's $1.00 when no cap is given (never billed with a cap)
  estimateDedicatedHostRate: async (input: any) => {
    const provider =
      input.billing_state === "stopped"
        ? 0.01
        : input.pricing_model === "spot"
          ? input.nebius_spot_max_price_per_gpu_hour != null
            ? Number(input.nebius_spot_max_price_per_gpu_hour)
            : 1
          : 4.5;
    const usd = provider * 1.1;
    return {
      hourly_cost_usd: usd.toFixed(6),
      pricing_snapshot: {
        version: 1,
        billing_state: input.billing_state,
        hourly_cost_usd: usd.toFixed(6),
        components: [
          {
            key: input.billing_state === "stopped" ? "disk" : "gpu",
            label: "x",
            hourly_cost_usd: usd.toFixed(6),
            billing_states:
              input.billing_state === "stopped"
                ? ["running", "stopped"]
                : ["running"],
          },
        ],
        configuration: {},
      },
    };
  },
}));
jest.mock("@cocalc/server/compute/provider", () => ({
  ...jest.requireActual("@cocalc/server/compute/provider"),
  quoteNebiusComputeSpotPrice: (...a: any[]) => (quote as any)(...a),
}));
jest.mock("@cocalc/server/compute/db", () => ({
  ...jest.requireActual("@cocalc/server/compute/db"),
  insertComputeVm: (...a: any[]) => (insertComputeVm as any)(...a),
  updateComputeVm: (...a: any[]) => (updateComputeVm as any)(...a),
  // the locked writes, on the owned VM as the current row
  updateComputeVmIf: async (
    id: string,
    applies: (vm: any) => boolean,
    updates: (vm: any) => any,
  ) =>
    applies(lockedVm ?? ownedVm)
      ? {
          vm: await (updateComputeVm as any)(id, updates(lockedVm ?? ownedVm)),
          applied: true,
        }
      : { vm: lockedVm ?? ownedVm, applied: false },
  allocateComputeVmPublicHostname: async () => "vm.example",
  resolveOwnedComputeVm: async () => ownedVm,
  appendComputeEvent: async () => undefined,
  enqueueComputeWork: async () => undefined,
}));

jest.mock("@cocalc/server/compute/scheduled-stop", () => ({
  ...jest.requireActual("@cocalc/server/compute/scheduled-stop"),
  requestScheduledVmState: async () => ({
    ...ownedVm,
    desired_state: "running",
  }),
}));
jest.mock("@cocalc/server/compute/volume-db", () => ({
  ...jest.requireActual("@cocalc/server/compute/volume-db"),
  resolveOwnedComputeVolume: async () => mockOwnedVolume,
}));

import {
  createVm,
  resizeVolume,
  setVmMachineType,
  setVmPricingModel,
} from "./compute";

const ACCOUNT = "22222222-2222-4222-8222-222222222222";

const COURSE = {
  kind: "course",
  pool_id: "33333333-3333-4333-8333-333333333333",
  grant_id: "44444444-4444-4444-8444-444444444444",
  payer_account_id: "55555555-5555-4555-8555-555555555555",
};

const createRequest = (overrides: any = {}) =>
  ({
    account_id: ACCOUNT,
    name: "gpu-box",
    provider: "nebius",
    region: "eu-north1",
    machine_type: "1gpu-16vcpu-200gb",
    provider_spec: { platform: "gpu-h100-sxm" },
    pricing_model: "spot",
    funding_mode: "account-prepaid",
    ssh_public_key: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGx test",
    idempotency_key: "create-1",
    ...overrides,
  }) as any;

function catalogRate(provider: number) {
  const usd = (provider * 1.1).toFixed(6);
  return {
    hourly_cost_usd: usd,
    provider_hourly_cost_usd: provider.toFixed(9),
    pricing_snapshot: {
      version: 1,
      billing_state: "running",
      hourly_cost_usd: usd,
      components: [
        {
          key: "gpu",
          label: "x",
          hourly_cost_usd: usd,
          billing_states: ["running"],
        },
      ],
      configuration: {},
    },
  };
}

function stoppedVm(overrides: any = {}) {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    name: "gpu-box",
    owner_account_id: ACCOUNT,
    project_id: null,
    provider: "nebius",
    region: "eu-north1",
    zone: null,
    machine_type: "1gpu-16vcpu-200gb",
    architecture: "x86_64",
    provider_spec: { platform: "gpu-h100-sxm" },
    cpu: 16,
    ram_gb: 200,
    gpu_type: "h100",
    gpu_count: 1,
    boot_disk_gb: 100,
    operating_system: "linux",
    funding_mode: "account-prepaid",
    state: "stopped",
    desired_state: "stopped",
    desired_pricing_model: "on_demand",
    effective_pricing_model: "on_demand",
    spot_hourly_price: catalogRate(1).hourly_cost_usd,
    on_demand_hourly_price: catalogRate(4.5).hourly_cost_usd,
    expires_at: null,
    metadata: {
      billing: {
        spot_supported: true,
        running_rates: { spot: catalogRate(1), on_demand: catalogRate(4.5) },
      },
    },
    ...overrides,
  };
}

describe("compute API Nebius Spot entry points (#684)", () => {
  beforeEach(() => {
    insertComputeVm.mockClear();
    updateComputeVm.mockClear();
    quote.mockClear();
  });

  it("createVm bills a new Spot VM at the live-quoted cap", async () => {
    await expect(createVm(createRequest())).rejects.toThrow(STOP);
    expect(quote).toHaveBeenCalledTimes(1);
    const row = (insertComputeVm.mock.calls[0] as any)[0];
    // live $2.000 + 20% = $2.400 cap; billed at the cap plus the 10% surcharge
    expect(row.metadata.billing.nebius_spot.max_price_per_gpu_hour).toBe(
      "2.400",
    );
    expect(Number(row.spot_hourly_price)).toBeCloseTo(2.4 * 1.1, 6);
    expect(
      Number(row.metadata.billing.running_rates.spot.hourly_cost_usd),
    ).toBeCloseTo(2.4 * 1.1, 6);
  });

  it("createVm refuses Nebius Spot for course-sponsored compute", async () => {
    await expect(
      createVm(
        createRequest({
          funding_source: COURSE,
          accept_course_retention: 2,
        }),
      ),
    ).rejects.toThrow(/Course-sponsored compute uses Standard pricing/);
    expect(insertComputeVm).not.toHaveBeenCalled();
  });

  it("createVm records which terms the owner of a course VM accepted, and refuses older clients", async () => {
    // as a page or CLI from before these terms sends it: it said that the VM's
    // disk isn't deleted
    const old = createRequest({
      pricing_model: "on_demand",
      funding_source: COURSE,
      browser_id: "browser",
      operating_system: "linux",
      architecture: "x86_64",
      allow_on_demand_fallback: false,
      ttl_minutes: null,
      stop_after_minutes: 360,
      boot_disk_gb: 100,
      configure_project_ssh: false,
    });
    for (const accept_course_retention of [undefined, true, 1, "2", 3])
      await expect(
        createVm({ ...old, accept_course_retention }),
      ).rejects.toThrow(/Reload the page, or upgrade the CoCalc CLI/);
    expect(insertComputeVm).not.toHaveBeenCalled();

    const request = { ...old, accept_course_retention: 2 };
    await expect(createVm(request)).rejects.toThrow(STOP);
    const { metadata } = (insertComputeVm.mock.calls[0] as any)[0];
    expect(metadata.billing.course_funding).toMatchObject({
      source: COURSE,
      retention_agreement: { version: 2, accepted_by: ACCOUNT },
    });

    // the site doesn't limit how long it keeps course disks: no new ones
    mockRetention = false;
    try {
      await expect(createVm(request)).rejects.toThrow(
        "New course VMs and volumes, and larger course volumes, are turned off",
      );
      expect(insertComputeVm).toHaveBeenCalledTimes(1);
      await expect(
        createVm({ ...request, funding_source: undefined }),
      ).rejects.toThrow(STOP);
    } finally {
      mockRetention = true;
    }
  });

  it("(control) createVm on Standard needs no quote", async () => {
    await expect(
      createVm(createRequest({ pricing_model: "on_demand" })),
    ).rejects.toThrow(STOP);
    expect(quote).not.toHaveBeenCalled();
    const row = (insertComputeVm.mock.calls[0] as any)[0];
    expect(row.metadata.billing.nebius_spot).toBeUndefined();
  });

  it("setVmPricingModel to Spot stores the live-quoted cap and rate", async () => {
    ownedVm = stoppedVm();
    await expect(
      setVmPricingModel({
        account_id: ACCOUNT,
        id_or_name: ownedVm.id,
        pricing_model: "spot",
        idempotency_key: "pricing-1",
      } as any),
    ).rejects.toThrow(STOP);
    const patch = (updateComputeVm.mock.calls[0] as any)[1];
    expect(patch.desired_pricing_model).toBe("spot");
    expect(patch.metadata.billing.nebius_spot.max_price_per_gpu_hour).toBe(
      "2.400",
    );
    // never the catalog's $1.10 spot rate
    expect(Number(patch.spot_hourly_price)).toBeCloseTo(2.4 * 1.1, 6);
    expect(
      Number(patch.metadata.billing.running_rates.spot.hourly_cost_usd),
    ).toBeCloseTo(2.4 * 1.1, 6);
  });

  it("a VM with a cloud /home can't be changed to Spot, only back from it", async () => {
    const vm = stoppedVm();
    const change = async (pricing_model: "spot" | "on_demand") =>
      await setVmPricingModel({
        account_id: ACCOUNT,
        id_or_name: vm.id,
        pricing_model,
        idempotency_key: "pricing-cloud-home",
      } as any);
    ownedVm = { ...vm, metadata: { ...vm.metadata, cloud_home: true } };
    await expect(change("spot")).rejects.toThrow("can't use Spot");
    expect(updateComputeVm).not.toHaveBeenCalled();
    expect(quote).not.toHaveBeenCalled();
    ownedVm = { ...ownedVm, desired_pricing_model: "spot" };
    await expect(change("on_demand")).rejects.toThrow(STOP);
    expect((updateComputeVm.mock.calls[0] as any)[1]).toMatchObject({
      desired_pricing_model: "on_demand",
    });
  });

  it("setVmMachineType on a Spot VM stores a new cap and rate", async () => {
    ownedVm = stoppedVm({
      machine_type: "1gpu-32vcpu-400gb",
      desired_pricing_model: "spot",
      effective_pricing_model: "spot",
      metadata: {
        billing: {
          spot_supported: true,
          running_rates: {
            spot: catalogRate(1.5),
            on_demand: catalogRate(4.5),
          },
          nebius_spot: { max_price_per_gpu_hour: "1.500" },
        },
      },
    });
    quote.mockResolvedValueOnce({
      region: "eu-north1",
      platform: "gpu-h100-sxm",
      price_per_gpu_hour: "2.500",
      quoted_at: "2026-11-06T00:00:00.000Z",
    });
    await expect(
      setVmMachineType({
        account_id: ACCOUNT,
        id_or_name: ownedVm.id,
        machine_type: "1gpu-16vcpu-200gb",
        idempotency_key: "machine-1",
      } as any),
    ).rejects.toThrow(STOP);
    const patch = (updateComputeVm.mock.calls[0] as any)[1];
    // live $2.500 + 20% = $3.000, never the old $1.500 cap
    expect(patch.metadata.billing.nebius_spot.max_price_per_gpu_hour).toBe(
      "3.000",
    );
    expect(Number(patch.spot_hourly_price)).toBeCloseTo(3 * 1.1, 6);
  });

  it("(control) setVmMachineType on a Standard VM drops any old cap", async () => {
    ownedVm = stoppedVm({
      machine_type: "1gpu-32vcpu-400gb",
      metadata: {
        billing: {
          spot_supported: true,
          running_rates: { spot: catalogRate(1), on_demand: catalogRate(4.5) },
          nebius_spot: { max_price_per_gpu_hour: "1.500" },
        },
      },
    });
    await expect(
      setVmMachineType({
        account_id: ACCOUNT,
        id_or_name: ownedVm.id,
        machine_type: "1gpu-16vcpu-200gb",
        idempotency_key: "machine-2",
      } as any),
    ).rejects.toThrow(STOP);
    expect(quote).not.toHaveBeenCalled();
    const patch = (updateComputeVm.mock.calls[0] as any)[1];
    expect(patch.metadata.billing.nebius_spot).toBeUndefined();
  });
});

describe("compute API provider change modes", () => {
  beforeEach(() => {
    insertComputeVm.mockClear();
    updateComputeVm.mockClear();
    quote.mockClear();
  });
  afterEach(() => {
    lockedVm = undefined;
    capabilityOverrides = {};
    maxBootDiskGb = 1000;
    mockMachineGpus = 1;
  });

  it("setVmMachineType rejects an unsupported machine-type change", async () => {
    capabilityOverrides = { machineTypeChange: "unsupported" };
    ownedVm = stoppedVm({ machine_type: "1gpu-32vcpu-400gb" });
    await expect(
      setVmMachineType({
        account_id: ACCOUNT,
        id_or_name: ownedVm.id,
        machine_type: "1gpu-16vcpu-200gb",
        idempotency_key: "machine-unsupported",
      } as any),
    ).rejects.toThrow("Nebius VMs cannot change their machine type");
    expect(updateComputeVm).not.toHaveBeenCalled();
  });

  it("setVmMachineType waits until the VM's last stop is billed, at its old prices", async () => {
    const change = () =>
      setVmMachineType({
        account_id: ACCOUNT,
        id_or_name: ownedVm.id,
        machine_type: "1gpu-16vcpu-200gb",
        idempotency_key: "machine-owed",
      } as any);
    const metadata = {
      pending_stop_settlement: {
        at: "2026-11-06T00:00:00.000Z",
        instance_generation: 1,
      },
    };
    ownedVm = stoppedVm({ machine_type: "1gpu-32vcpu-400gb", metadata });
    await expect(change()).rejects.toThrow("last stop is still being billed");
    // (or owed since it was read)
    ownedVm = stoppedVm({ machine_type: "1gpu-32vcpu-400gb" });
    lockedVm = { ...ownedVm, metadata };
    await expect(change()).rejects.toThrow("last stop is still being billed");
    expect(updateComputeVm).not.toHaveBeenCalled();
  });

  it("(control) an unchanged machine type is not a change", async () => {
    capabilityOverrides = { machineTypeChange: "unsupported" };
    ownedVm = stoppedVm();
    await expect(
      setVmMachineType({
        account_id: ACCOUNT,
        id_or_name: ownedVm.id,
        machine_type: ownedVm.machine_type,
        idempotency_key: "machine-same",
      } as any),
    ).resolves.toBeDefined();
    expect(updateComputeVm).not.toHaveBeenCalled();
  });

  it("setVmPricingModel rejects an unsupported pricing change", async () => {
    capabilityOverrides = { pricingModelChange: "unsupported" };
    ownedVm = stoppedVm();
    await expect(
      setVmPricingModel({
        account_id: ACCOUNT,
        id_or_name: ownedVm.id,
        pricing_model: "spot",
        idempotency_key: "pricing-unsupported",
      } as any),
    ).rejects.toThrow("Nebius VMs cannot change their pricing model");
    expect(updateComputeVm).not.toHaveBeenCalled();
    expect(quote).not.toHaveBeenCalled();
  });

  it("createVm never allows Standard fallback without pricing changes", async () => {
    capabilityOverrides = { pricingModelChange: "unsupported" };
    await expect(
      createVm(createRequest({ allow_on_demand_fallback: true })),
    ).rejects.toThrow(STOP);
    const row = (insertComputeVm.mock.calls[0] as any)[0];
    expect(row.allow_on_demand_fallback).toBe(false);
  });

  it("(control) createVm keeps a requested Standard fallback", async () => {
    await expect(
      createVm(createRequest({ allow_on_demand_fallback: true })),
    ).rejects.toThrow(STOP);
    const row = (insertComputeVm.mock.calls[0] as any)[0];
    expect(row.allow_on_demand_fallback).toBe(true);
  });

  it("a machine-fixed boot disk is exempt from max_boot_disk_gb", async () => {
    capabilityOverrides = { bootDiskFixedByMachine: true };
    maxBootDiskGb = 10; // below the machine's 20 GB disk
    await expect(
      createVm(createRequest({ pricing_model: "on_demand" })),
    ).rejects.toThrow(STOP);
    const row = (insertComputeVm.mock.calls[0] as any)[0];
    expect(row.boot_disk_gb).toBe(20);
  });

  it("(control) a chosen boot disk is limited by max_boot_disk_gb", async () => {
    maxBootDiskGb = 10;
    await expect(
      createVm(createRequest({ pricing_model: "on_demand" })),
    ).rejects.toThrow("boot_disk_gb must be an integer from 20 to 10");
    expect(insertComputeVm).not.toHaveBeenCalled();
  });

  it("a machine-fixed boot disk cannot be resized at creation", async () => {
    capabilityOverrides = { bootDiskFixedByMachine: true };
    await expect(
      createVm(createRequest({ pricing_model: "on_demand", boot_disk_gb: 50 })),
    ).rejects.toThrow("is fixed at 20 GB");
    expect(insertComputeVm).not.toHaveBeenCalled();
  });

  it("createVm requires a /home volume where the provider needs one", async () => {
    capabilityOverrides = { homeVolume: "required" };
    await expect(
      createVm(createRequest({ pricing_model: "on_demand" })),
    ).rejects.toThrow("VMs need a /home volume");
    expect(insertComputeVm).not.toHaveBeenCalled();
  });

  it("a stopped VM without a boot disk costs nothing as a VM", async () => {
    capabilityOverrides = { stoppedVmKeepsBootDisk: false };
    await expect(
      createVm(createRequest({ pricing_model: "on_demand" })),
    ).rejects.toThrow(STOP);
    const billing = (insertComputeVm.mock.calls[0] as any)[0].metadata.billing;
    expect(Number(billing.stopped_rate.hourly_cost_usd)).toBe(0);
    expect(billing.stopped_rate.pricing_snapshot.components).toEqual([]);
    // the running rate is unchanged: the instance, not the volume
    expect(Number(billing.running_rates.on_demand.hourly_cost_usd)).toBeCloseTo(
      4.5 * 1.1,
      6,
    );
  });

  it("(control) a stopped VM keeping its boot disk bills it", async () => {
    await expect(
      createVm(createRequest({ pricing_model: "on_demand" })),
    ).rejects.toThrow(STOP);
    const billing = (insertComputeVm.mock.calls[0] as any)[0].metadata.billing;
    expect(Number(billing.stopped_rate.hourly_cost_usd)).toBeCloseTo(
      0.01 * 1.1,
      6,
    );
  });

  it("a stopped VM may change to a different GPU configuration where allowed", async () => {
    capabilityOverrides = { stoppedMachineChange: "any-machine-in-region" };
    mockMachineGpus = 2;
    ownedVm = stoppedVm({ machine_type: "1gpu-32vcpu-400gb" });
    await expect(
      setVmMachineType({
        account_id: ACCOUNT,
        id_or_name: ownedVm.id,
        machine_type: "1gpu-16vcpu-200gb",
        idempotency_key: "machine-gpu",
      } as any),
    ).rejects.toThrow(STOP);
    expect((updateComputeVm.mock.calls[0] as any)[1]).toMatchObject({
      gpu_count: 2,
    });
  });

  it("(control) elsewhere the GPU configuration must stay the same", async () => {
    mockMachineGpus = 2;
    ownedVm = stoppedVm({ machine_type: "1gpu-32vcpu-400gb" });
    await expect(
      setVmMachineType({
        account_id: ACCOUNT,
        id_or_name: ownedVm.id,
        machine_type: "1gpu-16vcpu-200gb",
        idempotency_key: "machine-gpu-2",
      } as any),
    ).rejects.toThrow("changing GPU type or count is not supported");
  });

  it("a machine-fixed boot disk follows the new machine", async () => {
    capabilityOverrides = { bootDiskFixedByMachine: true };
    ownedVm = stoppedVm({
      machine_type: "1gpu-32vcpu-400gb",
      boot_disk_gb: 100,
    });
    await expect(
      setVmMachineType({
        account_id: ACCOUNT,
        id_or_name: ownedVm.id,
        machine_type: "1gpu-16vcpu-200gb",
        idempotency_key: "machine-disk",
      } as any),
    ).rejects.toThrow(STOP);
    expect((updateComputeVm.mock.calls[0] as any)[1]).toMatchObject({
      boot_disk_gb: 20,
    });
  });

  it("refuses to enlarge a volume where the provider can't", async () => {
    capabilityOverrides = { volumeResize: "unsupported" };
    mockOwnedVolume = {
      id: "44444444-4444-4444-8444-444444444444",
      name: "home",
      provider: "nebius",
      region: "eu-north1",
      size_gb: 93,
      metadata: {},
    };
    await expect(
      resizeVolume({
        account_id: ACCOUNT,
        id_or_name: "home",
        size_gb: 186,
        idempotency_key: "resize-1",
      } as any),
    ).rejects.toThrow("volumes can't be enlarged");
    expect(updateComputeVm).not.toHaveBeenCalled();
  });
});

describe("a stopped-VM change awaiting authorization across the worker's writes", () => {
  // read stopped, with a start's mark and failures from an earlier run
  const readVm = () =>
    stoppedVm({
      provider: "gcp",
      region: "us-west1",
      zone: "us-west1-a",
      machine_type: "e2-standard-2",
      provider_spec: {},
      gpu_type: null,
      gpu_count: 0,
      metadata: {
        start_awaiting_ready: true,
        provision_failures: { count: 2, last_at: "2026-11-06T00:00:00Z" },
        billing: {
          spot_supported: true,
          running_rates: { spot: catalogRate(1), on_demand: catalogRate(4.5) },
        },
      },
    });
  // started and ready meanwhile: mark and failures cleared, runtime observed
  const startedVm = (vm: any) => ({
    ...vm,
    state: "ready",
    desired_state: "running",
    metadata: {
      runtime: { instance_id: "i-1" },
      billing: vm.metadata.billing,
    },
  });
  beforeEach(() => {
    updateComputeVm.mockClear();
    quote.mockClear();
  });
  afterEach(() => {
    lockedVm = undefined;
  });

  it("a pricing change is refused once the VM was started", async () => {
    ownedVm = readVm();
    lockedVm = startedVm(ownedVm);
    await expect(
      setVmPricingModel({
        account_id: ACCOUNT,
        id_or_name: ownedVm.id,
        pricing_model: "spot",
        idempotency_key: "pricing-started",
      } as any),
    ).rejects.toThrow("stop the VM before changing its pricing model");
    expect(updateComputeVm).not.toHaveBeenCalled();
  });

  it("a Nebius Spot pricing change patches its keys on the current metadata", async () => {
    ownedVm = stoppedVm({
      metadata: { ...stoppedVm().metadata, start_awaiting_ready: true },
    });
    // stopped again, after a run that was ready
    lockedVm = {
      ...ownedVm,
      metadata: {
        runtime: { instance_id: "i-1" },
        billing: ownedVm.metadata.billing,
      },
    };
    await expect(
      setVmPricingModel({
        account_id: ACCOUNT,
        id_or_name: ownedVm.id,
        pricing_model: "spot",
        idempotency_key: "pricing-current",
      } as any),
    ).rejects.toThrow(STOP);
    const patch = (updateComputeVm.mock.calls[0] as any)[1];
    expect(patch.metadata.start_awaiting_ready).toBeUndefined();
    expect(patch.metadata.runtime).toEqual({ instance_id: "i-1" });
    expect(patch.metadata.billing.nebius_spot.max_price_per_gpu_hour).toBe(
      "2.400",
    );
  });

  it("a machine change is refused once the VM was started", async () => {
    ownedVm = stoppedVm({ machine_type: "1gpu-32vcpu-400gb" });
    lockedVm = startedVm(ownedVm);
    await expect(
      setVmMachineType({
        account_id: ACCOUNT,
        id_or_name: ownedVm.id,
        machine_type: "1gpu-16vcpu-200gb",
        idempotency_key: "machine-started",
      } as any),
    ).rejects.toThrow("stop the VM before changing its machine type");
    expect(updateComputeVm).not.toHaveBeenCalled();
  });

  it("a machine change patches its keys on the current metadata", async () => {
    ownedVm = stoppedVm({
      machine_type: "1gpu-32vcpu-400gb",
      metadata: {
        ...stoppedVm().metadata,
        start_awaiting_ready: true,
        provision_failures: { count: 2 },
      },
    });
    lockedVm = {
      ...ownedVm,
      metadata: {
        runtime: { instance_id: "i-1" },
        billing: ownedVm.metadata.billing,
      },
    };
    await expect(
      setVmMachineType({
        account_id: ACCOUNT,
        id_or_name: ownedVm.id,
        machine_type: "1gpu-16vcpu-200gb",
        idempotency_key: "machine-current",
      } as any),
    ).rejects.toThrow(STOP);
    const patch = (updateComputeVm.mock.calls[0] as any)[1];
    expect(patch.metadata.start_awaiting_ready).toBeUndefined();
    expect(patch.metadata.provision_failures).toBeUndefined();
    expect(patch.metadata.runtime).toEqual({ instance_id: "i-1" });
    expect(patch.metadata.machine).toEqual({ cpu: 16, ram_gb: 200 });
  });
});
