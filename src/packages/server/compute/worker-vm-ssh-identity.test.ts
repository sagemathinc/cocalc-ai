/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A VM's own SSH identity is forgotten only after the provider confirmed the
// VM's deletion, and compute code reaches the bay key only through the
// identity selector.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

let vmRow: any;
const order: string[] = [];

jest.mock("./db", () => ({
  ...jest.requireActual("./db"),
  // (updateComputeVmIf: the check and the write, against this mock)
  updateComputeVmIf: async (id: string, patch: any, holds: any) => {
    const m = jest.requireMock("./db") as any;
    const current = await m.getComputeVmById(id);
    return current && holds(current)
      ? { vm: await m.updateComputeVm(id, patch) }
      : { vm: current, skipped: true };
  },
  getComputeVmById: async () => vmRow,
  updateComputeVm: async (_id: string, patch: any) => {
    if (patch.state === "deleted") order.push("marked deleted");
    vmRow = { ...vmRow, ...patch };
    return vmRow;
  },
  updateComputeInstance: async () => undefined,
  appendComputeEvent: async () => undefined,
  enqueueComputeWork: async () => undefined,
  // (a removal decides on the current row: here, meant to be deleted)
  decideVmDeletion: async () =>
    vmRow?.desired_state === "deleted"
      ? { decision: "delete", row: vmRow }
      : { decision: "keep", reverted: false },
  revertLegacySystemDeletions: async () => [],
}));
jest.mock("./volume-db", () => ({
  ...jest.requireActual("./volume-db"),
  detachComputeVolumeFromVm: async () => undefined,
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
const deleteProviderComputeVm = jest.fn(async () => {
  order.push("provider delete");
});
jest.mock("./provider", () => ({
  ...jest.requireActual("./provider"),
  stopProviderComputeVm: async () => undefined,
  deleteProviderComputeVm: (...a: any[]) =>
    (deleteProviderComputeVm as any)(...a),
  releaseProviderComputePublicAddress: async () => undefined,
}));
const deleteComputeVmSshIdentity = jest.fn(async (_id: string) => {
  order.push("identity deleted");
});
jest.mock("./vm-ssh-identity", () => ({
  ...jest.requireActual("./vm-ssh-identity"),
  deleteComputeVmSshIdentity: (...a: any[]) =>
    (deleteComputeVmSshIdentity as any)(...a),
}));
// a deleted VM's cloud /home volumes are detached (deletion.postgres.test.ts)
jest.mock("./cloud-home/deletion", () => ({
  ...jest.requireActual("./cloud-home/deletion"),
  detachCloudVolumesOfDeletedVm: async () => {
    order.push("cloud volumes detached");
    return 0;
  },
}));
// billing closure is covered elsewhere; record where it happens
jest.mock("@cocalc/server/project-host/spend", () => ({
  ...jest.requireActual("@cocalc/server/project-host/spend"),
  closeDedicatedHostPurchaseSessionForAccount: async () => {
    order.push("billing closed");
  },
}));

import { handleComputeWork } from "./worker";

function vm(overrides: any = {}) {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    name: "box",
    owner_account_id: "22222222-2222-4222-8222-222222222222",
    provider: "gcp",
    region: "us-west1",
    zone: "us-west1-a",
    machine_type: "n2-standard-4",
    provider_instance_id: "instance-1",
    state: "stopped",
    desired_state: "deleted",
    instance_generation: 1,
    ssh_user: "user",
    public_ip: null,
    home_volume_id: null,
    metadata: {},
    ...overrides,
  };
}

const removeWork = () =>
  handleComputeWork({
    id: "work-1",
    resource_kind: "vm",
    resource_id: vmRow.id,
    action: "delete",
    idempotency_key: "delete-1",
  } as any);

beforeEach(() => {
  order.length = 0;
  deleteProviderComputeVm.mockClear();
  deleteComputeVmSshIdentity.mockClear();
});

describe("a deleted VM's SSH identity", () => {
  it("is deleted after the provider confirmed the VM's deletion", async () => {
    vmRow = vm();
    await removeWork();
    expect(deleteComputeVmSshIdentity).toHaveBeenCalledWith(vmRow.id);
    expect(order.indexOf("identity deleted")).toBeGreaterThan(
      order.indexOf("marked deleted"),
    );
    expect(order.indexOf("marked deleted")).toBeGreaterThan(
      order.indexOf("provider delete"),
    );
  });

  it("is kept while the provider deletion fails", async () => {
    vmRow = vm();
    deleteProviderComputeVm.mockRejectedValueOnce(new Error("provider busy"));
    await expect(removeWork()).rejects.toThrow("provider busy");
    expect(deleteComputeVmSshIdentity).not.toHaveBeenCalled();
  });

  it("a failed identity delete does not fail the confirmed removal", async () => {
    vmRow = vm();
    deleteComputeVmSshIdentity.mockRejectedValueOnce(new Error("db down"));
    await expect(removeWork()).resolves.toBeUndefined();
    expect(vmRow.state).toBe("deleted");
  });
});

describe("the bay SSH key", () => {
  it("is reached from compute code only through the identity selector", () => {
    const dirs = [__dirname, join(__dirname, "providers")];
    const users = dirs.flatMap((dir) =>
      readdirSync(dir)
        .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
        .filter((f) =>
          readFileSync(join(dir, f), "utf8").includes(
            "getHostOwnerBaySshIdentity",
          ),
        )
        .map((f) => f),
    );
    expect(users).toEqual(["vm-ssh-identity.ts"]);
  });
});
