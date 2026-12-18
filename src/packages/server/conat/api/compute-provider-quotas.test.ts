/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// `cocalc vm quotas`: the provider's quota allowances, for site admins only.

let mockAdmin = false;
const mockAllowances = jest.fn();

jest.mock("@cocalc/server/accounts/is-admin", () => ({
  __esModule: true,
  default: async () => mockAdmin,
}));
jest.mock("@cocalc/server/compute/providers/nebius-quota-service", () => ({
  applyNebiusQuotas: async (catalog: any) => catalog,
  getNebiusQuotaAllowances: (...a: any[]) => mockAllowances(...a),
  invalidateNebiusQuotaCache: () => undefined,
  nebiusQuotaRefusal: async () => undefined,
}));
jest.mock("@cocalc/database/settings/server-settings", () => ({
  getServerSettings: async () => ({}),
}));
jest.mock("@cocalc/database/pool", () => ({
  __esModule: true,
  default: () => ({ query: async () => ({ rows: [] }) }),
}));

import { listProviderQuotas } from "./compute";

const ACCOUNT = "22222222-2222-4222-8222-222222222222";

beforeEach(() => {
  mockAdmin = false;
  mockAllowances.mockReset();
  mockAllowances.mockResolvedValue([
    {
      name: "compute.instance.non-gpu.vcpu",
      region: "us-central1",
      limit: 0,
      usage: 0,
      state: "active",
      usage_state: "not_used",
      unit: "",
      service: "compute",
      description: "vCPUs of VMs without GPUs",
    },
    {
      name: "compute.instance.gpu.h100",
      region: "eu-north1",
      limit: 32,
      usage: 40,
      state: "active",
      usage_state: "used",
      unit: "",
      service: "compute",
      description: "H100 GPUs",
    },
    {
      name: "compute.instance.count",
      region: "eu-north1",
      limit: undefined,
      usage: 3,
      state: "active",
      usage_state: "used",
      unit: "",
      service: "compute",
      description: "VMs",
    },
  ]);
});

describe("listing provider quotas", () => {
  it("is refused to anyone but a site admin, before Nebius is asked", async () => {
    await expect(
      listProviderQuotas({ account_id: ACCOUNT, provider: "nebius" }),
    ).rejects.toThrow("not authorized");
    await expect(
      listProviderQuotas({ provider: "nebius" } as any),
    ).rejects.toThrow();
    expect(mockAllowances).not.toHaveBeenCalled();
  });

  it("lists every quota for an admin, read now, by region and name", async () => {
    mockAdmin = true;
    const quotas = await listProviderQuotas({
      account_id: ACCOUNT,
      provider: "nebius",
    });
    expect(mockAllowances).toHaveBeenCalledWith({ fresh: true });
    expect(quotas.map(({ region, name }) => `${region} ${name}`)).toEqual([
      "eu-north1 compute.instance.count",
      "eu-north1 compute.instance.gpu.h100",
      "us-central1 compute.instance.non-gpu.vcpu",
    ]);
    expect(quotas[0]).not.toHaveProperty("available");
    expect(quotas[1]).toMatchObject({ limit: 32, usage: 40, available: 0 });
    expect(quotas[2]).toMatchObject({
      provider: "nebius",
      limit: 0,
      usage: 0,
      available: 0,
      state: "active",
    });
  });

  it("is for Nebius only", async () => {
    mockAdmin = true;
    await expect(
      listProviderQuotas({ account_id: ACCOUNT, provider: "gcp" as any }),
    ).rejects.toThrow("can't be listed for provider 'gcp'");
  });
});
