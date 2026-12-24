/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A VM's home volume is a separate resource: deleting the VM detaches the
// volume and keeps it (William, Dec 11 2026: "keep it. The home volumes are a
// completely separate database object from the VM, and they can be attached
// to the VM"). Every provider, including ones whose stop deletes the
// instance, keeps this.

const VOLUME_ID = "33333333-3333-4333-8333-333333333333";
let vmRow: any;
const volumeRow = {
  id: VOLUME_ID,
  name: "home",
  provider: "gcp",
  state: "ready",
  desired_state: "ready",
  attached_vm_id: "11111111-1111-4111-8111-111111111111",
  metadata: {},
};
const events: string[] = [];

// any query a mock below misses fails, instead of reaching real SQL
jest.mock("@cocalc/database/pool", () =>
  require("@cocalc/server/test/unmocked-sql").unmockedSqlPoolModule(),
);
jest.mock("./db", () => ({
  ...jest.requireActual("./db"),
  getComputeVmById: async () => vmRow,
  updateComputeVm: async (_id: string, patch: any) => {
    vmRow = { ...vmRow, ...patch };
    return vmRow;
  },
  updateComputeVmIf: async (
    _id: string,
    applies: (vm: any) => boolean,
    updates: (vm: any) => any,
  ) => {
    // (the conditional update, on the in-memory row)
    if (!applies(vmRow)) return { vm: vmRow, applied: false };
    vmRow = { ...vmRow, ...updates(vmRow) };
    return { vm: vmRow, applied: true };
  },
  updateComputeInstance: async () => undefined,
  appendComputeEvent: async () => undefined,
  enqueueComputeWork: async (work: any) => {
    events.push(`enqueue ${work.resource_kind ?? "vm"} ${work.action}`);
  },
}));
jest.mock("./volume-db", () => ({
  ...jest.requireActual("./volume-db"),
  getComputeVolumeById: async () => volumeRow,
  updateComputeVolume: async (_id: string, patch: any) => {
    events.push(`update volume ${JSON.stringify(patch)}`);
    return { ...volumeRow, ...patch };
  },
  confirmComputeVolumeSize: async (_id: string, _size: any, patch: any) => {
    events.push(`update volume ${JSON.stringify(patch)}`);
    return { volume: { ...volumeRow, ...patch }, grown: false };
  },
  detachComputeVolumeFromVm: async (vmId: string) => {
    events.push(`detach volume from ${vmId.slice(0, 8)}`);
  },
}));
jest.mock("./contract", () => ({
  ...jest.requireActual("./contract"),
  isComputeVmV2: () => true,
}));
jest.mock("./project-access", () => ({
  ...jest.requireActual("./project-access"),
  listComputeVmProjectAccess: async () => [],
}));
jest.mock("../cloud/dns", () => ({
  ...jest.requireActual("../cloud/dns"),
  deleteHostDns: async () => undefined,
}));
jest.mock("@cocalc/server/projects/managed-vm-ssh-config", () => ({
  syncManagedVmProjectSshConfig: async () => undefined,
}));
jest.mock("@cocalc/server/project-host/spend", () => ({
  ...jest.requireActual("@cocalc/server/project-host/spend"),
  closeDedicatedHostPurchaseSessionForAccount: async () => undefined,
}));
jest.mock("./provider", () => ({
  ...jest.requireActual("./provider"),
  stopProviderComputeVm: async (_vm: any, opts: any) => {
    events.push(`stop VM ${JSON.stringify(opts)}`);
  },
  deleteProviderComputeVm: async () => {
    events.push("delete VM instance");
  },
  releaseProviderComputePublicAddress: async () => undefined,
  // the provider confirms nothing uses the volume any more
  inspectProviderComputeVolume: async () => ({ users: [], size_gb: 50 }),
  deleteProviderComputeVolume: async () => {
    events.push("DELETE PROVIDER VOLUME");
  },
}));

import { handleComputeWork } from "./worker";

function vm(provider: string) {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    name: "box",
    owner_account_id: "22222222-2222-4222-8222-222222222222",
    provider,
    region: "us-west1",
    zone: provider === "gcp" ? "us-west1-a" : null,
    machine_type: "m",
    provider_instance_id: "instance-1",
    state: "stopped",
    desired_state: "deleted",
    instance_generation: 1,
    ssh_user: "user",
    public_ip: null,
    home_volume_id: VOLUME_ID,
    metadata: {},
  };
}

describe("deleting a VM keeps its home volume", () => {
  it.each([
    ["gcp", true],
    ["nebius", true],
    ["nebius", false],
  ])(
    "%s: detaches the volume and never deletes it (asked for by a person: %s)",
    async (provider, requested) => {
      events.length = 0;
      vmRow = vm(provider);
      if (requested) vmRow.metadata = { delete_requested: true };
      await handleComputeWork({
        id: "work-1",
        resource_kind: "vm",
        resource_id: vmRow.id,
        action: "delete",
        idempotency_key: "delete-1",
      } as any);
      expect(vmRow.state).toBe("deleted");
      // (one that the provider reports in error is deleted all the same if a
      // person asked: an automatic delete waits, for what is on the volume)
      expect(events.indexOf(`stop VM {"beforeDelete":${requested}}`)).toBe(
        events.findIndex((e) => /^stop VM|^delete VM/.test(e)),
      );
      expect(events).toContain("delete VM instance");
      expect(events).toContain("detach volume from 11111111");
      // the volume row is only detached: never marked deleted, never
      // deleted at the provider, no volume work queued
      expect(events).not.toContain("DELETE PROVIDER VOLUME");
      expect(events.filter((e) => e.includes('"desired_state"'))).toEqual([]);
      expect(events.filter((e) => e.startsWith("enqueue volume"))).toEqual([]);
      // detached only after the provider deleted the instance
      expect(events.indexOf("detach volume from 11111111")).toBeGreaterThan(
        events.indexOf("delete VM instance"),
      );
    },
  );
});
