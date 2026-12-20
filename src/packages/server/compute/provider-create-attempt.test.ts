/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Every provider's volume create is recorded as attempted BEFORE the
// provider is asked, so a create whose result is lost (the call dispatched,
// then an ordinary error) still leaves the record: its outcome isn't taken as
// known, and a settlement refuses until the record says it may proceed.

const order: string[] = [];
// (whether the attempt is recorded: false = the work's lease is lost, or the
//  volume is deleted or being deleted)
let recorded = true;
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
    order.push(`attempt ${recorded ? "recorded" : "not recorded"} ${id}`);
    return recorded;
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
        ensure: async (
          _volume: unknown,
          _spec: unknown,
          _creds: unknown,
          beforeCreate: () => Promise<void>,
        ) => {
          await beforeCreate();
          order.push("provider create dispatched");
          // (the create went out; its result is lost)
          throw new Error("connection reset after the create was sent");
        },
      },
    }),
  };
});

import {
  ensureProviderComputeVolume,
  providerComputeVolumeSettlementAbsent,
} from "./provider";

it.each(["gcp", "nebius", "hyperstack", "runpod"])(
  "%s: the attempt is recorded before the provider is asked, and stays when the result is lost",
  async (provider) => {
    order.length = 0;
    recorded = true;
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

const row = (provider: string) =>
  ({
    id: "vol-1",
    provider,
    region: "r",
    provider_disk_id: "cocalc-vol-x",
    desired_size_gb: 10,
    disk_type: "ssd",
    owner_account_id: "22222222-2222-4222-8222-222222222222",
    metadata: {},
  }) as any;

it.each(["gcp", "nebius", "hyperstack", "runpod"])(
  "%s: when the attempt can't be recorded (lease lost, or deleted meanwhile), the provider is never asked",
  async (provider) => {
    order.length = 0;
    recorded = false;
    await expect(ensureProviderComputeVolume(row(provider))).rejects.toThrow(
      "nothing was created",
    );
    expect(order).toEqual(["attempt not recorded vol-1"]);
    recorded = true;
  },
);

it.each(["gcp", "nebius", "runpod"])(
  "%s: no strict read that can prove a volume absent, so a settlement lookup refuses",
  async (provider) => {
    await expect(
      providerComputeVolumeSettlementAbsent(row(provider)),
    ).rejects.toThrow("no strict read");
  },
);

it("the real adapters: only Hyperstack has a strict settlement read today", () => {
  const { getComputeProviderAdapter } = jest.requireActual("./providers");
  const has = (p: string) =>
    typeof getComputeProviderAdapter(p).volumes?.settlementAbsent ===
    "function";
  expect(["gcp", "nebius", "hyperstack", "runpod"].filter(has)).toEqual([
    "hyperstack",
  ]);
});

it.each(["gcp", "nebius", "runpod"])(
  "the real %s adapter records the attempt before its create call",
  async (provider) => {
    const { getComputeProviderAdapter } = jest.requireActual("./providers");
    const ops = getComputeProviderAdapter(provider).volumes;
    await expect(
      ops.ensure(
        { ...row(provider), disk_type: "balanced", zone: "us-central1-a" },
        {
          name: "cocalc-vol-x",
          size_gb: 10,
          disk_type: "balanced",
          labels: {},
        },
        {},
        async () => {
          throw new Error("the attempt is recorded first");
        },
      ),
    ).rejects.toThrow("the attempt is recorded first");
  },
);
