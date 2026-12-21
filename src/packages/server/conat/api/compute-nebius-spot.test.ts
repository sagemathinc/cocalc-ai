/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// TEST-ONLY SEAM: every Hyperstack path is blocked in code (see
// compute/providers/hyperstack-block); most tests here exercise the logic
// behind the block, so they bypass it. The block's own describe below sets
// mockRealBlock and gets the real block.
let mockRealBlock = false;
jest.mock("@cocalc/server/compute/providers/hyperstack-block", () => {
  const actual = jest.requireActual(
    "@cocalc/server/compute/providers/hyperstack-block",
  );
  return {
    ...actual,
    hyperstackBlocked: () =>
      mockRealBlock ? actual.hyperstackBlocked() : false,
  };
});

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
let mockHyperstackEnabled = false;
jest.mock("@cocalc/database/settings/server-settings", () => ({
  getServerSettings: async () => ({
    project_hosts_nebius_surcharge_percent: 10,
    nebius_spot_headroom_percent: 20,
    hyperstack_api_key: "synthetic-key",
    compute_vm_hyperstack_enabled: mockHyperstackEnabled,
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
  allocateComputeVmPublicHostname: async () => "vm.example",
  resolveOwnedComputeVm: async () => ownedVm,
  resolveProjectComputeVm: async () => ownedVm,
  setComputeVmProvisionFailures: (...a: any[]) =>
    mockSetProvisionFailures(...a),
  appendComputeEvent: async () => undefined,
  enqueueComputeWork: async () => undefined,
}));

jest.mock("@cocalc/server/conat/project-remote-access", () => ({
  ...jest.requireActual("@cocalc/server/conat/project-remote-access"),
  resolveProjectReferenceAllowRemote: async () => ({ project_id: "p" }),
}));
jest.mock("@cocalc/server/compute/host-authorization", () => ({
  ...jest.requireActual("@cocalc/server/compute/host-authorization"),
  assertComputeProjectAssignedToHost: async () => undefined,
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
  authorizeProjectSshKeyFromHost,
  authorizeSshKey,
  createVm,
  createVolume,
  deleteVm,
  grantVmProjectAccess,
  revokeSshKey,
  revokeVmProjectAccess,
  deleteVolume,
  resizeVolume,
  setVmFundingMode,
  setVmTtl,
  setVolumeFundingMode,
  startVm,
  stopVm,
  setVmMachineType,
  setVmPricingModel,
} from "./compute";
import { HYPERSTACK_BLOCKED } from "@cocalc/server/compute/providers/hyperstack-switch";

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

describe("compute API with Hyperstack turned off (key set)", () => {
  const OFF = "Hyperstack is turned off";
  const hyperstackVm = () =>
    stoppedVm({
      provider: "hyperstack",
      region: "CANADA-1",
      machine_type: "n3-A100x1",
      provider_spec: {},
    });
  beforeEach(() => {
    mockHyperstackEnabled = false;
    insertComputeVm.mockClear();
    updateComputeVm.mockClear();
  });
  afterEach(() => {
    mockHyperstackEnabled = false;
  });

  it("create VM: refused before any row", async () => {
    await expect(
      createVm(
        createRequest({
          provider: "hyperstack",
          region: "CANADA-1",
          machine_type: "n3-A100x1",
          provider_spec: {},
          pricing_model: "on_demand",
        }),
      ),
    ).rejects.toThrow(OFF);
    expect(insertComputeVm).not.toHaveBeenCalled();
  });

  it("machine change: refused before any write", async () => {
    ownedVm = hyperstackVm();
    await expect(
      setVmMachineType({
        account_id: ACCOUNT,
        id_or_name: ownedVm.id,
        machine_type: "n3-L40x1",
        idempotency_key: "machine-1",
      } as any),
    ).rejects.toThrow(OFF);
    expect(updateComputeVm).not.toHaveBeenCalled();
  });

  it("start: refused before any write; stop still works", async () => {
    ownedVm = hyperstackVm();
    await expect(
      startVm({
        account_id: ACCOUNT,
        id_or_name: ownedVm.id,
        idempotency_key: "start-1",
      } as any),
    ).rejects.toThrow(OFF);
    expect(updateComputeVm).not.toHaveBeenCalled();
    ownedVm = hyperstackVm({ state: "running", desired_state: "running" });
    // (the stop isn't refused by the switch)
    const stopped = await stopVm({
      account_id: ACCOUNT,
      id_or_name: ownedVm.id,
      idempotency_key: "stop-1",
    } as any).catch((e) => e);
    expect(`${stopped}`).not.toContain(OFF);
  });

  it("create volume: refused before anything", async () => {
    await expect(
      createVolume({
        account_id: ACCOUNT,
        name: "home",
        provider: "hyperstack",
        region: "CANADA-1",
        size_gb: 50,
        funding_mode: "account-prepaid",
        idempotency_key: "vol-1",
      } as any),
    ).rejects.toThrow(OFF);
  });

  it("(control) on: the create passes the switch (it stops later, at the catalog)", async () => {
    mockHyperstackEnabled = true;
    const err = await createVm(
      createRequest({
        provider: "hyperstack",
        region: "CANADA-1",
        machine_type: "n3-A100x1",
        provider_spec: {},
        pricing_model: "on_demand",
      }),
    ).catch((e) => e);
    expect(`${err}`).not.toContain(OFF);
  });
});

describe("compute API with the Hyperstack code block (key set, turned on)", () => {
  const hyperstackVm = (overrides: any = {}) =>
    stoppedVm({
      provider: "hyperstack",
      region: "CANADA-1",
      machine_type: "n3-A100x1",
      provider_spec: {},
      ...overrides,
    });
  const hyperstackVolume = {
    id: "33333333-3333-4333-8333-333333333333",
    name: "home",
    owner_account_id: ACCOUNT,
    project_id: null,
    provider: "hyperstack",
    region: "CANADA-1",
    size_gb: 50,
    state: "ready",
    desired_state: "ready",
    funding_mode: "account-prepaid",
    metadata: {},
  };
  const id = { account_id: ACCOUNT, idempotency_key: "op-1" };
  const SSH_KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGx test";
  beforeEach(() => {
    mockRealBlock = true;
    mockHyperstackEnabled = true;
    insertComputeVm.mockClear();
    updateComputeVm.mockClear();
    ownedVm = hyperstackVm({ state: "running", desired_state: "running" });
    mockOwnedVolume = hyperstackVolume;
  });
  afterEach(() => {
    mockRealBlock = false;
    mockHyperstackEnabled = false;
  });

  it("create VM: refused before any row", async () => {
    await expect(
      createVm(
        createRequest({
          provider: "hyperstack",
          region: "CANADA-1",
          machine_type: "n3-A100x1",
          provider_spec: {},
          pricing_model: "on_demand",
        }),
      ),
    ).rejects.toThrow(HYPERSTACK_BLOCKED);
    expect(insertComputeVm).not.toHaveBeenCalled();
  });

  it("create volume: refused", async () => {
    await expect(
      createVolume({
        ...id,
        name: "home",
        provider: "hyperstack",
        region: "CANADA-1",
        size_gb: 50,
        funding_mode: "account-prepaid",
      } as any),
    ).rejects.toThrow(HYPERSTACK_BLOCKED);
  });

  const vmPaths: Array<[string, () => Promise<unknown>]> = [
    ["start", () => startVm({ ...id, id_or_name: ownedVm.id } as any)],
    ["stop", () => stopVm({ ...id, id_or_name: ownedVm.id } as any)],
    ["delete", () => deleteVm({ ...id, id_or_name: ownedVm.id } as any)],
    [
      "machine change",
      () =>
        setVmMachineType({
          ...id,
          id_or_name: ownedVm.id,
          machine_type: "n3-L40x1",
        } as any),
    ],
    [
      "pricing change",
      () =>
        setVmPricingModel({
          ...id,
          id_or_name: ownedVm.id,
          pricing_model: "spot",
        } as any),
    ],
    [
      "TTL change",
      () => setVmTtl({ ...id, id_or_name: ownedVm.id, ttl_minutes: 60 } as any),
    ],
    [
      "funding change",
      () =>
        setVmFundingMode({
          ...id,
          id_or_name: ownedVm.id,
          funding_mode: "account-postpaid",
        } as any),
    ],
    [
      "SSH key authorization",
      () =>
        authorizeSshKey({
          ...id,
          id_or_name: ownedVm.id,
          ssh_public_key: SSH_KEY,
        } as any),
    ],
    [
      "SSH key revocation",
      () =>
        revokeSshKey({
          ...id,
          id_or_name: ownedVm.id,
          ssh_public_key: SSH_KEY,
        } as any),
    ],
    [
      "project access grant",
      () =>
        grantVmProjectAccess({
          ...id,
          id_or_name: ownedVm.id,
          project_id: "33333333-3333-4333-8333-333333333334",
          ssh_public_key: SSH_KEY,
        } as any),
    ],
    [
      "project access revocation",
      () =>
        revokeVmProjectAccess({
          ...id,
          id_or_name: ownedVm.id,
          project_id: "33333333-3333-4333-8333-333333333334",
        } as any),
    ],
    [
      "project key authorization (from its host)",
      () =>
        authorizeProjectSshKeyFromHost({
          host_id: "host-1",
          project_id: "33333333-3333-4333-8333-333333333334",
          id_or_name: ownedVm.id,
          ssh_public_key: SSH_KEY,
          idempotency_key: "op-1",
        } as any),
    ],
  ];
  it.each(vmPaths)("VM %s: refused before any write", async (_name, call) => {
    await expect(call()).rejects.toThrow(HYPERSTACK_BLOCKED);
    expect(updateComputeVm).not.toHaveBeenCalled();
  });

  const volumePaths: Array<[string, () => Promise<unknown>]> = [
    [
      "resize",
      () =>
        resizeVolume({
          ...id,
          id_or_name: hyperstackVolume.id,
          size_gb: 100,
        } as any),
    ],
    [
      "delete",
      () => deleteVolume({ ...id, id_or_name: hyperstackVolume.id } as any),
    ],
    [
      "funding change",
      () =>
        setVolumeFundingMode({
          ...id,
          id_or_name: hyperstackVolume.id,
          funding_mode: "account-postpaid",
        } as any),
    ],
  ];
  it.each(volumePaths)("volume %s: refused", async (_name, call) => {
    await expect(call()).rejects.toThrow(HYPERSTACK_BLOCKED);
  });

  it("(control) a Nebius VM's stop is not refused by the block", async () => {
    ownedVm = stoppedVm({ state: "running", desired_state: "running" });
    const err = await stopVm({ ...id, id_or_name: ownedVm.id } as any).catch(
      (e) => e,
    );
    expect(`${err}`).not.toContain(HYPERSTACK_BLOCKED);
  });
});
