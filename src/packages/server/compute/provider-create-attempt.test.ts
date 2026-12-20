/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Every provider's volume create is recorded as attempted BEFORE the
// provider is asked, so a create whose result is lost (the call dispatched,
// then an ordinary error) still leaves the record: its outcome isn't taken as
// known, and a settlement refuses until the record says it may proceed.

const order: string[] = [];
jest.mock("@cocalc/database/settings/server-settings", () => ({
  getServerSettings: async () => ({
    compute_vm_gcp_enabled: true,
    project_hosts_nebius_enabled: true,
    compute_vm_hyperstack_enabled: true,
    compute_vm_runpod_enabled: true,
  }),
}));
jest.mock("./volume-db", () => ({
  ...jest.requireActual("./volume-db"),
  recordComputeVolumeCreateAttempt: async (id: string) => {
    order.push(`attempt recorded ${id}`);
  },
}));
jest.mock("./providers", () => {
  const actual = jest.requireActual("./providers");
  return {
    ...actual,
    getComputeProviderAdapter: (provider: string) => ({
      ...actual.getComputeProviderAdapter(provider),
      getContext: async () => ({ config: {}, creds: {} }),
      volumes: {
        ensure: async () => {
          order.push("provider create dispatched");
          // (the create went out; its result is lost)
          throw new Error("connection reset after the create was sent");
        },
      },
    }),
  };
});

import { ensureProviderComputeVolume } from "./provider";

it.each(["gcp", "nebius", "hyperstack", "runpod"])(
  "%s: the attempt is recorded before the provider is asked, and stays when the result is lost",
  async (provider) => {
    order.length = 0;
    await expect(
      ensureProviderComputeVolume({
        id: "vol-1",
        provider,
        region: "r",
        provider_disk_id: "cocalc-vol-x",
        desired_size_gb: 10,
        disk_type: "ssd",
        owner_account_id: "22222222-2222-4222-8222-222222222222",
        metadata: {},
      } as any),
    ).rejects.toThrow("connection reset");
    expect(order).toEqual([
      "attempt recorded vol-1",
      "provider create dispatched",
    ]);
  },
);
