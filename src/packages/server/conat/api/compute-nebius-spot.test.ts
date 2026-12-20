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
const mockSetProvisionFailures = jest.fn(async (..._a: any[]) => undefined);
const mockAccountHomeBay = { value: undefined as string | undefined };
jest.mock("@cocalc/server/inter-bay/accounts", () => ({
  getAccountHomeBayId: async () =>
    mockAccountHomeBay.value ??
    jest.requireActual("@cocalc/server/bay-config").getConfiguredBayId(),
}));
jest.mock("@cocalc/util/compute-vm-providers", () => {
  const actual = jest.requireActual("@cocalc/util/compute-vm-providers");
  return {
    ...actual,
    getManagedComputeProviderCapabilities: (id: any) => ({
      ...actual.getManagedComputeProviderCapabilities(id),
      ...capabilityOverrides,
    }),
    effectiveVmCapabilities: (vm: any) =>
      actual.applyVmCapabilityOverrides(
        {
          ...actual.getManagedComputeProviderCapabilities(vm.provider),
          ...capabilityOverrides,
        },
        vm,
      ),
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
// (every provider's switch on; a test may turn one off)
const mockSettings: Record<string, unknown> = {
  compute_vm_gcp_enabled: true,
  project_hosts_nebius_enabled: true,
  compute_vm_hyperstack_enabled: true,
  compute_vm_runpod_enabled: true,
  project_hosts_nebius_surcharge_percent: 10,
  nebius_spot_headroom_percent: 20,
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
  allocateComputeVmPublicHostname: async () => "vm.example",
  resolveOwnedComputeVm: async () => ownedVm,
  setComputeVmProvisionFailures: (...a: any[]) =>
    mockSetProvisionFailures(...a),
  appendComputeEvent: async () => undefined,
  enqueueComputeWork: (...a: any[]) => mockEnqueueComputeWork(...a),
}));
const mockEnqueueComputeWork = jest.fn(async () => undefined);

// a Nebius quota of ours: undefined leaves room, a string refuses
let mockQuotaRefusal: string | undefined;
const mockQuotaRefusalCalls: any[] = [];
jest.mock("@cocalc/server/compute/providers/nebius-quota-service", () => ({
  applyNebiusQuotas: async (catalog: any) => catalog,
  getNebiusQuotaAllowances: async () => [],
  invalidateNebiusQuotaCache: () => undefined,
  nebiusQuotaRefusal: async (opts: any) => {
    mockQuotaRefusalCalls.push(opts);
    return mockQuotaRefusal;
  },
}));

jest.mock("@cocalc/server/compute/scheduled-stop", () => ({
  ...jest.requireActual("@cocalc/server/compute/scheduled-stop"),
  requestScheduledVmState: async () => ({
    ...ownedVm,
    desired_state: "running",
  }),
  // the transactional commit (compute/vm-move-start.concurrency.test.ts) as
  // the plain write it makes
  commitStoppedVmChange: async ({ vm, updates }: any) =>
    await (updateComputeVm as any)(vm.id, updates),
}));
let cloudHomeConfigured = false;
// retention ready (or an admin's override): new cloud /home VMs allowed
let newCloudHomeRefusal: string | undefined;
jest.mock("@cocalc/server/compute/cloud-home/health", () => ({
  assertNewCloudHomeVmAllowed: async () => {
    if (newCloudHomeRefusal) throw new Error(newCloudHomeRefusal);
  },
}));
jest.mock("@cocalc/server/compute/cloud-home/config", () => ({
  ...jest.requireActual("@cocalc/server/compute/cloud-home/config"),
  getCloudHomeConfig: async () =>
    cloudHomeConfigured
      ? { bucketPrefix: "test", r2: { account_id: "acct" } }
      : undefined,
}));
// the regions whose cloud /home bucket is verified
let mockUsableCloudHomeRegions = ["enam", "weur"];
jest.mock("@cocalc/server/compute/cloud-home/buckets", () => ({
  usableVmHomeRegions: async () => mockUsableCloudHomeRegions,
}));
jest.mock("node:fs/promises", () => ({
  ...jest.requireActual("node:fs/promises"),
  access: async () => undefined,
}));
jest.mock("@cocalc/server/compute/volume-db", () => ({
  ...jest.requireActual("@cocalc/server/compute/volume-db"),
  resolveOwnedComputeVolume: async () => mockOwnedVolume,
}));

import { mapCloudRegionToR2Region } from "@cocalc/util/consts/r2-regions";
import {
  createVm,
  resizeVolume,
  startVm,
  setVmMachineType,
  setVmPricingModel,
} from "./compute";
import { stoppedVmMayMoveRegion } from "@cocalc/server/compute/cloud-home/vm-move";

const ACCOUNT = "22222222-2222-4222-8222-222222222222";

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
          funding_source: {
            kind: "course",
            pool_id: "33333333-3333-4333-8333-333333333333",
            grant_id: "44444444-4444-4444-8444-444444444444",
            payer_account_id: "55555555-5555-4555-8555-555555555555",
          },
        }),
      ),
    ).rejects.toThrow(/Course-sponsored compute uses Standard pricing/);
    expect(insertComputeVm).not.toHaveBeenCalled();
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

  it("createVm makes a VM without a /home volume, where it is recommended, only with an explicit temporary /home", async () => {
    capabilityOverrides = { homeVolume: "recommended" };
    await expect(
      createVm(createRequest({ pricing_model: "on_demand" })),
    ).rejects.toThrow("unless created with a temporary /home");
    expect(insertComputeVm).not.toHaveBeenCalled();
    // (the harness stops right after the row is written)
    await expect(
      createVm(
        createRequest({ pricing_model: "on_demand", temporary_home: true }),
      ),
    ).rejects.toThrow(STOP);
    const row = (insertComputeVm.mock.calls[0] as any)[0];
    expect(row.home_volume_id ?? null).toBeNull();
    // recorded, so every start can tell it from a VM whose volume was lost
    expect(row.metadata.temporary_home).toBe(true);
  });

  it("cloud /home is refused where the provider doesn't support it, or combined with a temporary /home", async () => {
    capabilityOverrides = { homeVolume: "recommended" };
    await expect(
      createVm(createRequest({ pricing_model: "on_demand", cloud_home: true })),
    ).rejects.toThrow("cloud /home isn't available");
    await expect(
      createVm(
        createRequest({
          pricing_model: "on_demand",
          cloud_home: true,
          temporary_home: true,
        }),
      ),
    ).rejects.toThrow("either a volume, temporary or in the cloud");
    expect(insertComputeVm).not.toHaveBeenCalled();
  });

  it("(control) a required /home volume can't be replaced by a temporary one", async () => {
    capabilityOverrides = { homeVolume: "required" };
    await expect(
      createVm(
        createRequest({ pricing_model: "on_demand", temporary_home: true }),
      ),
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

  it("an explicit start gets a fresh set of provisioning attempts", async () => {
    mockSetProvisionFailures.mockClear();
    ownedVm = stoppedVm({
      metadata: {
        ...stoppedVm().metadata,
        provision_failures: { count: 2, last_at: "2026-12-12T00:00:00Z" },
      },
    });
    await startVm({
      account_id: ACCOUNT,
      id_or_name: ownedVm.id,
      idempotency_key: "start-fresh",
    } as any);
    expect(mockSetProvisionFailures).toHaveBeenCalledWith(ownedVm.id, null);
  });
});

describe("a Nebius quota with no room", () => {
  const REFUSAL =
    "Nebius has no capacity left for this machine type in eu-north1 for CoCalc right now (quota reached); choose another machine or region";
  beforeEach(() => {
    insertComputeVm.mockClear();
    updateComputeVm.mockClear();
    mockSetProvisionFailures.mockClear();
    mockQuotaRefusalCalls.length = 0;
    mockQuotaRefusal = REFUSAL;
  });
  afterEach(() => {
    mockQuotaRefusal = undefined;
    capabilityOverrides = {};
  });

  it("refuses a create with a plain-language error", async () => {
    await expect(
      createVm(createRequest({ pricing_model: "on_demand" })),
    ).rejects.toThrow(REFUSAL);
    expect(insertComputeVm).not.toHaveBeenCalled();
    expect(mockQuotaRefusalCalls).toEqual([
      {
        region: "eu-north1",
        machine: {
          platform: "gpu-h100-sxm",
          vcpus: 16,
          memory_gib: 200,
          gpus: 1,
          // a new VM's boot disk
          boot_disk_gb: 20,
        },
        exclude_vm_id: undefined,
      },
    ]);
  });

  it("refuses a start up front, not counting the VM itself as pending", async () => {
    ownedVm = stoppedVm();
    await expect(
      startVm({
        account_id: ACCOUNT,
        id_or_name: ownedVm.id,
        idempotency_key: "start-quota",
      } as any),
    ).rejects.toThrow(REFUSAL);
    expect(mockQuotaRefusalCalls[0]).toMatchObject({
      region: "eu-north1",
      machine: { platform: "gpu-h100-sxm", gpus: 1 },
      exclude_vm_id: ownedVm.id,
    });
    // nothing was asked of the worker
    expect(mockSetProvisionFailures).not.toHaveBeenCalled();
    // its kept boot disk is no new disk
    expect(mockQuotaRefusalCalls[0].machine.boot_disk_gb).toBeUndefined();
  });

  it("a cloud /home VM's start needs its new boot disk too", async () => {
    ownedVm = stoppedVm({
      metadata: {
        ...stoppedVm().metadata,
        cloud_home: true,
        temporary_home: true,
      },
    });
    await expect(
      startVm({
        account_id: ACCOUNT,
        id_or_name: ownedVm.id,
        idempotency_key: "start-quota-cloud",
      } as any),
    ).rejects.toThrow(REFUSAL);
    expect(mockQuotaRefusalCalls[0].machine.boot_disk_gb).toBe(100);
  });

  it("(control) a VM already asked to run is not checked again", async () => {
    ownedVm = stoppedVm({ state: "starting", desired_state: "running" });
    await startVm({
      account_id: ACCOUNT,
      id_or_name: ownedVm.id,
      idempotency_key: "start-again",
    } as any);
    expect(mockQuotaRefusalCalls).toEqual([]);
  });

  it("refuses a start when the VM's provider is turned off, before any check", async () => {
    mockQuotaRefusal = undefined;
    ownedVm = stoppedVm();
    mockSettings.project_hosts_nebius_enabled = false;
    try {
      await expect(
        startVm({
          account_id: ACCOUNT,
          id_or_name: ownedVm.id,
          idempotency_key: "start-off",
        } as any),
      ).rejects.toThrow("Nebius VMs are turned off on this site");
      expect(mockQuotaRefusalCalls).toEqual([]);
      expect(mockSetProvisionFailures).not.toHaveBeenCalled();
    } finally {
      mockSettings.project_hosts_nebius_enabled = true;
    }
  });

  it("(control) a start with room goes ahead", async () => {
    mockQuotaRefusal = undefined;
    ownedVm = stoppedVm();
    await startVm({
      account_id: ACCOUNT,
      id_or_name: ownedVm.id,
      idempotency_key: "start-room",
    } as any);
    expect(mockQuotaRefusalCalls).toHaveLength(1);
    expect(mockSetProvisionFailures).toHaveBeenCalledWith(ownedVm.id, null);
  });

  it("refuses a change to another machine", async () => {
    capabilityOverrides = { stoppedMachineChange: "any-machine-in-region" };
    ownedVm = stoppedVm({ machine_type: "1gpu-32vcpu-400gb" });
    await expect(
      setVmMachineType({
        account_id: ACCOUNT,
        id_or_name: ownedVm.id,
        machine_type: "1gpu-16vcpu-200gb",
        idempotency_key: "machine-quota",
      } as any),
    ).rejects.toThrow(REFUSAL);
    expect(updateComputeVm).not.toHaveBeenCalled();
    expect(mockQuotaRefusalCalls[0].exclude_vm_id).toBe(ownedVm.id);
  });
});

describe("a stopped VM moving to another region", () => {
  it("is allowed only for cloud /home on a cloud /home provider", () => {
    const cloud = { cloud_home: true, temporary_home: true };
    expect(
      stoppedVmMayMoveRegion({
        provider: "runpod",
        home_volume_id: null,
        metadata: cloud,
      } as any),
    ).toBe(true);
    // a home volume is tied to its region
    expect(
      stoppedVmMayMoveRegion({
        provider: "runpod",
        home_volume_id: "v1",
        metadata: cloud,
      } as any),
    ).toBe(false);
    // a temporary /home: the move is pointless but the rule is cloud only
    expect(
      stoppedVmMayMoveRegion({
        provider: "runpod",
        home_volume_id: null,
        metadata: { temporary_home: true },
      } as any),
    ).toBe(false);
    // Nebius keeps other stopped VMs' boot disks, but not a cloud /home
    // VM's: it moves like the others
    expect(
      stoppedVmMayMoveRegion({
        provider: "nebius",
        home_volume_id: null,
        metadata: cloud,
      } as any),
    ).toBe(true);
    // ...unlike a Nebius VM whose /home is on its kept boot disk
    expect(
      stoppedVmMayMoveRegion({
        provider: "nebius",
        home_volume_id: null,
        metadata: {},
      } as any),
    ).toBe(false);
    // not a cloud /home provider
    expect(
      stoppedVmMayMoveRegion({
        provider: "gcp",
        home_volume_id: null,
        metadata: cloud,
      } as any),
    ).toBe(false);
  });
});

describe("a cloud /home VM on Nebius", () => {
  beforeEach(() => {
    insertComputeVm.mockClear();
    updateComputeVm.mockClear();
    cloudHomeConfigured = true;
  });
  afterEach(() => {
    cloudHomeConfigured = false;
    newCloudHomeRefusal = undefined;
  });

  it("is refused, with the site's reason, while retention isn't ready", async () => {
    newCloudHomeRefusal = "New cloud /home VMs are disabled on this site";
    await expect(
      createVm(createRequest({ pricing_model: "on_demand", cloud_home: true })),
    ).rejects.toThrow("New cloud /home VMs are disabled on this site");
    expect(insertComputeVm).not.toHaveBeenCalled();
  });

  it("is created with a generous boot disk, and costs nothing when stopped", async () => {
    await expect(
      createVm(createRequest({ pricing_model: "on_demand", cloud_home: true })),
    ).rejects.toThrow(STOP);
    const row = (insertComputeVm.mock.calls[0] as any)[0];
    expect(row.boot_disk_gb).toBe(100);
    expect(row.metadata).toMatchObject({ cloud_home: true });
    expect(Number(row.metadata.billing.stopped_rate.hourly_cost_usd)).toBe(0);
  });

  describe("the region of its storage", () => {
    afterEach(() => {
      mockUsableCloudHomeRegions = ["enam", "weur"];
    });
    const created = () => (insertComputeVm.mock.calls[0] as any)[0];

    it("by default, the R2 region nearest the VM, recorded on the VM", async () => {
      await expect(
        createVm(
          createRequest({ pricing_model: "on_demand", cloud_home: true }),
        ),
      ).rejects.toThrow(STOP);
      expect(created().metadata.cloud_home_region).toBe(
        mapCloudRegionToR2Region(created().region),
      );
    });

    it("a chosen region (verified) overrides the default", async () => {
      const nearest = mapCloudRegionToR2Region(
        createRequest({ pricing_model: "on_demand" }).region,
      );
      const other = nearest === "enam" ? "weur" : "enam";
      await expect(
        createVm(
          createRequest({
            pricing_model: "on_demand",
            cloud_home: true,
            cloud_home_region: other.toUpperCase(),
          }),
        ),
      ).rejects.toThrow(STOP);
      expect(created().metadata.cloud_home_region).toBe(other);
    });

    it("is refused in a region whose storage isn't verified, or unknown", async () => {
      await expect(
        createVm(
          createRequest({
            pricing_model: "on_demand",
            cloud_home: true,
            cloud_home_region: "oc",
          }),
        ),
      ).rejects.toThrow(
        "cloud /home storage in Oceania isn't available on this site right now (available: Eastern North America, Western Europe)",
      );
      await expect(
        createVm(
          createRequest({
            pricing_model: "on_demand",
            cloud_home: true,
            cloud_home_region: "mars",
          }),
        ),
      ).rejects.toThrow("unknown cloud /home region 'mars'");
      mockUsableCloudHomeRegions = [];
      await expect(
        createVm(
          createRequest({ pricing_model: "on_demand", cloud_home: true }),
        ),
      ).rejects.toThrow(/isn't available on this site right now$/);
      expect(insertComputeVm).not.toHaveBeenCalled();
    });

    it("is only for cloud /home VMs", async () => {
      await expect(
        createVm(
          createRequest({
            pricing_model: "on_demand",
            cloud_home_region: "enam",
          }),
        ),
      ).rejects.toThrow("cloud_home_region is only for cloud /home VMs");
    });
  });

  it("is refused off the account's home bay (no inter-bay shred yet)", async () => {
    mockAccountHomeBay.value = "some-other-bay";
    try {
      await expect(
        createVm(
          createRequest({ pricing_model: "on_demand", cloud_home: true }),
        ),
      ).rejects.toThrow(/home bay/);
      expect(insertComputeVm).not.toHaveBeenCalled();
    } finally {
      mockAccountHomeBay.value = undefined;
    }
  });

  it("keeps an explicit boot disk size", async () => {
    await expect(
      createVm(
        createRequest({
          pricing_model: "on_demand",
          cloud_home: true,
          boot_disk_gb: 60,
        }),
      ),
    ).rejects.toThrow(STOP);
    expect((insertComputeVm.mock.calls[0] as any)[0].boot_disk_gb).toBe(60);
  });

  it("(control) a Nebius VM with /home on its boot disk bills it when stopped", async () => {
    await expect(
      createVm(createRequest({ pricing_model: "on_demand", boot_disk_gb: 60 })),
    ).rejects.toThrow(STOP);
    const row = (insertComputeVm.mock.calls[0] as any)[0];
    expect(row.metadata.cloud_home).toBeUndefined();
    expect(
      Number(row.metadata.billing.stopped_rate.hourly_cost_usd),
    ).toBeCloseTo(0.011, 6);
  });

  it("a start may choose the boot disk size (repriced first)", async () => {
    ownedVm = stoppedVm({
      metadata: {
        ...stoppedVm().metadata,
        cloud_home: true,
        temporary_home: true,
      },
    });
    await expect(
      startVm({
        account_id: ACCOUNT,
        id_or_name: ownedVm.id,
        boot_disk_gb: 300,
        idempotency_key: "start-disk",
      } as any),
    ).rejects.toThrow(STOP);
    const patch = (updateComputeVm.mock.calls[0] as any)[1];
    expect(patch.boot_disk_gb).toBe(300);
    expect(Number(patch.metadata.billing.stopped_rate.hourly_cost_usd)).toBe(0);
  });

  it("(control) a start without a size, or with the same size, changes nothing", async () => {
    ownedVm = stoppedVm({
      metadata: { ...stoppedVm().metadata, cloud_home: true },
    });
    await startVm({
      account_id: ACCOUNT,
      id_or_name: ownedVm.id,
      boot_disk_gb: 100,
      idempotency_key: "start-same",
    } as any);
    await startVm({
      account_id: ACCOUNT,
      id_or_name: ownedVm.id,
      idempotency_key: "start-plain",
    } as any);
    expect(updateComputeVm).not.toHaveBeenCalled();
  });
});

// A parser-valid synthetic Nebius config: fake strings only, never a secret.
const SYNTHETIC_NEBIUS_CONFIG = JSON.stringify({
  "eu-north1": {
    nebius_credentials_json: JSON.stringify({
      "subject-credentials": {
        iss: "serviceaccount-fake",
        kid: "publickey-fake",
        "private-key": "FAKE PRIVATE KEY FOR TESTS",
      },
    }),
    nebius_parent_id: "project-fake",
    nebius_subnet_id: "subnet-fake",
  },
});

describe("a provider switched off, with its credentials set", () => {
  beforeEach(() => {
    mockSettings.nebius_region_config_json = SYNTHETIC_NEBIUS_CONFIG;
    insertComputeVm.mockClear();
    updateComputeVm.mockClear();
    mockEnqueueComputeWork.mockClear();
    mockSetProvisionFailures.mockClear();
    quote.mockClear();
    mockQuotaRefusal = undefined;
    mockQuotaRefusalCalls.length = 0;
  });
  afterEach(() => {
    mockSettings.project_hosts_nebius_enabled = true;
    delete mockSettings.nebius_region_config_json;
  });

  it("the synthetic credentials parse (so they are really set)", () => {
    const { parseNebiusRegionConfig } = jest.requireActual(
      "@cocalc/server/cloud/nebius-credentials",
    );
    expect(
      Object.keys(parseNebiusRegionConfig(SYNTHETIC_NEBIUS_CONFIG)),
    ).toEqual(["eu-north1"]);
  });

  const createOnStandard = () =>
    createVm(createRequest({ pricing_model: "on_demand" }));
  const start = () => {
    ownedVm = stoppedVm();
    return startVm({
      account_id: ACCOUNT,
      id_or_name: ownedVm.id,
      idempotency_key: "start-switch",
    } as any);
  };

  it("create VM: refused before any row; (control) switched on, it reaches the insert", async () => {
    mockSettings.project_hosts_nebius_enabled = false;
    await expect(createOnStandard()).rejects.toThrow(
      "Nebius VMs are turned off on this site",
    );
    expect(insertComputeVm).not.toHaveBeenCalled();
    expect(mockEnqueueComputeWork).not.toHaveBeenCalled();
    expect(mockQuotaRefusalCalls).toEqual([]);
    mockSettings.project_hosts_nebius_enabled = true;
    await expect(createOnStandard()).rejects.toThrow(STOP);
    expect(insertComputeVm).toHaveBeenCalledTimes(1);
  });

  it("start: refused before any check or write; (control) switched on, it goes ahead", async () => {
    mockSettings.project_hosts_nebius_enabled = false;
    await expect(start()).rejects.toThrow(
      "Nebius VMs are turned off on this site",
    );
    expect(updateComputeVm).not.toHaveBeenCalled();
    expect(mockSetProvisionFailures).not.toHaveBeenCalled();
    expect(mockEnqueueComputeWork).not.toHaveBeenCalled();
    expect(mockQuotaRefusalCalls).toEqual([]);
    mockSettings.project_hosts_nebius_enabled = true;
    await start();
    expect(mockQuotaRefusalCalls).toHaveLength(1);
    expect(mockSetProvisionFailures).toHaveBeenCalled();
  });
});
