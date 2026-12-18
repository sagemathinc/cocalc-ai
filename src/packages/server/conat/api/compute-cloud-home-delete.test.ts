/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Deleting a cloud /home VM (its /home deleted by default, or kept), and the
// owner's kept volumes (compute.listCloudVolumes, compute.deleteCloudVolume)
// through the real entry points. The SQL of the shred itself is covered by
// cloud-home/deletion.postgres.test.ts.

let ownedVm: any;
const events: any[][] = [];
const work: any[][] = [];
const vmUpdates: any[][] = [];
const mockRoute = jest.fn(async (..._a: any[]) => undefined);
const mockFreshAuth = jest.fn(async (..._a: any[]) => undefined);
const mockRecordVmDeletion = jest.fn(async (opts: any) => ({
  vm: { ...ownedVm, desired_state: "deleted", state: "deleting" },
  shredded: opts.cloud_home === "delete" ? [{ id: "v", role: "home" }] : [],
  replay: false,
}));
const mockDeleteKept = jest.fn(async (..._a: any[]) => ({
  found: true,
  shredded: true,
}));
const mockListOwner = jest.fn(async (..._a: any[]): Promise<any[]> => []);
const mockRenewKept = jest.fn(
  async (..._a: any[]): Promise<any> => ({
    found: true,
    expires_at: new Date("2027-06-15T00:00:00Z"),
  }),
);

function query(sql: string, params: any[] = []) {
  if (/INSERT INTO compute_resource_events/.test(sql)) {
    events.push(params);
    return { rows: [], rowCount: 1 };
  }
  if (/INSERT INTO compute_resource_work/.test(sql)) {
    work.push(params);
    return { rows: [], rowCount: 1 };
  }
  if (/UPDATE compute_vms\s+SET/.test(sql)) {
    vmUpdates.push(params);
    return {
      rows: [{ ...ownedVm, desired_state: "deleted", state: "deleting" }],
    };
  }
  return { rows: [] };
}

jest.mock("@cocalc/database/pool", () => ({
  __esModule: true,
  default: () => ({ query: async (sql: string, p?: any[]) => query(sql, p) }),
}));
jest.mock("@cocalc/server/compute/owner-resource-mutation", () => ({
  ...jest.requireActual("@cocalc/server/compute/owner-resource-mutation"),
  routeComputeOwnerMutation: (...a: any[]) => mockRoute(...a),
  requireComputeOwnerFreshAuth: (...a: any[]) => mockFreshAuth(...a),
}));
jest.mock("@cocalc/server/compute/db", () => ({
  ...jest.requireActual("@cocalc/server/compute/db"),
  resolveOwnedComputeVm: async ({ owner_account_id }: any) =>
    ownedVm && ownedVm.owner_account_id === owner_account_id
      ? ownedVm
      : undefined,
}));
jest.mock("@cocalc/server/compute/cloud-home/deletion", () => ({
  recordVmDeletion: (opts: any) => mockRecordVmDeletion(opts),
  deleteKeptCloudVolume: (...a: any[]) => mockDeleteKept(...a),
  listOwnerCloudVolumes: (...a: any[]) => mockListOwner(...a),
  renewKeptCloudVolume: (...a: any[]) => mockRenewKept(...a),
}));

import {
  CLOUD_HOME_KEEP_REMOVED,
  deleteCloudVolume,
  deleteVm,
  listCloudVolumes,
  renewCloudVolume,
} from "./compute";

const ACCOUNT = "22222222-2222-4222-8222-222222222222";
const VM_ID = "11111111-1111-4111-8111-111111111111";
const VOLUME = "44444444-4444-4444-8444-444444444444";

function vm(overrides: any = {}) {
  return {
    id: VM_ID,
    name: "gpu-box",
    owner_account_id: ACCOUNT,
    project_id: null,
    provider: "hyperstack",
    region: "CANADA-1",
    machine_type: "n3-RTX-A6000x1",
    operating_system: "linux",
    funding_mode: "account-prepaid",
    state: "stopped",
    desired_state: "stopped",
    instance_generation: 3,
    metadata: { temporary_home: true, cloud_home: true },
    ...overrides,
  };
}

beforeEach(() => {
  ownedVm = vm();
  events.length = 0;
  work.length = 0;
  vmUpdates.length = 0;
  mockFreshAuth.mockReset();
  mockRecordVmDeletion.mockClear();
  mockDeleteKept.mockClear();
  mockListOwner.mockClear();
  mockRenewKept.mockClear();
});

const del = (overrides: any = {}) => ({
  account_id: ACCOUNT,
  id_or_name: VM_ID,
  idempotency_key: "del-1",
  ...overrides,
});

describe("compute.deleteVm of a cloud /home VM", () => {
  it("deleting the drive is never assumed: an omitted choice is refused, from the owner or an agent", async () => {
    await expect(deleteVm(del())).rejects.toThrow(
      /has a cloud drive \(\/home\): deleting the VM deletes the drive, permanently\. To confirm, say cloud_home: 'delete'/,
    );
    expect(mockRecordVmDeletion).not.toHaveBeenCalled();
    expect(work).toEqual([]);
    expect(events).toEqual([]);
  });

  it("deletes /home when asked: the decision and the shred are one call (one transaction)", async () => {
    const result = await deleteVm(del({ cloud_home: "delete" }));
    expect(mockFreshAuth).toHaveBeenCalled();
    expect(mockRecordVmDeletion).toHaveBeenCalledWith({
      vm_id: VM_ID,
      cloud_home: "delete",
      actor_account_id: ACCOUNT,
      actor_kind: "human",
      idempotency_key: "del-1",
    });
    // never a separate, non-transactional VM update
    expect(vmUpdates).toEqual([]);
    expect(result.desired_state).toBe("deleted");
    expect(work[0]).toEqual(expect.arrayContaining([VM_ID, "delete"]));
    const event = events.find((e) => e.includes("delete"));
    expect(event?.[11]).toEqual({ cloud_home: "delete" });
  });

  it("Keep was removed: an old client's, CLI's or approval's keep is refused before anything changes, never turned into a delete", async () => {
    await expect(deleteVm(del({ cloud_home: "keep" }))).rejects.toThrow(
      CLOUD_HOME_KEEP_REMOVED,
    );
    expect(mockFreshAuth).not.toHaveBeenCalled();
    expect(mockRecordVmDeletion).not.toHaveBeenCalled();
    expect(vmUpdates).toEqual([]);
    expect(work).toEqual([]);
    expect(events).toEqual([]);
    // (the same idempotency key, retried with keep after a delete, too)
    await deleteVm(del({ cloud_home: "delete" }));
    mockRecordVmDeletion.mockClear();
    await expect(deleteVm(del({ cloud_home: "keep" }))).rejects.toThrow(
      CLOUD_HOME_KEEP_REMOVED,
    );
    expect(mockRecordVmDeletion).not.toHaveBeenCalled();
  });

  it("refuses an unknown choice before anything happens", async () => {
    await expect(deleteVm(del({ cloud_home: "maybe" }))).rejects.toThrow(
      /cloud_home must be 'delete'/,
    );
    expect(mockRecordVmDeletion).not.toHaveBeenCalled();
    expect(work).toEqual([]);
  });

  it("the same decision again (a retry) records nothing new", async () => {
    mockRecordVmDeletion.mockResolvedValueOnce({
      vm: { ...ownedVm, desired_state: "deleted", state: "deleting" },
      shredded: [],
      replay: true,
    });
    await deleteVm(del({ cloud_home: "delete" }));
    expect(events.find((e) => e.includes("delete"))).toBeUndefined();
    // (the deletion's work is idempotent: queued again only if missing)
    expect(work[0]).toEqual(expect.arrayContaining([VM_ID, "delete"]));
  });

  it("a delete of a VM whose Keep was recorded before the removal is refused (the recorded Keep stands)", async () => {
    mockRecordVmDeletion.mockRejectedValueOnce(
      Object.assign(new Error("already being deleted with its /home kept"), {
        code: 409,
      }),
    );
    await expect(deleteVm(del({ cloud_home: "delete" }))).rejects.toThrow(
      /already being deleted/,
    );
    expect(events).toEqual([]);
    expect(work).toEqual([]);
  });

  it("without fresh auth nothing is shredded", async () => {
    mockFreshAuth.mockRejectedValueOnce(new Error("fresh auth required"));
    await expect(deleteVm(del({ cloud_home: "delete" }))).rejects.toThrow(
      /fresh auth/,
    );
    expect(mockRecordVmDeletion).not.toHaveBeenCalled();
  });

  it("a VM without cloud /home is deleted as before", async () => {
    ownedVm = vm({ metadata: {} });
    await deleteVm(del());
    expect(mockRecordVmDeletion).not.toHaveBeenCalled();
    expect(vmUpdates).toHaveLength(1);
    // the explicit deletion's marker, written on the current row
    expect(vmUpdates[0]).toEqual([ownedVm.id, "human"]);
  });

  it("a key reserved for the system is refused before anything changes", async () => {
    ownedVm = vm({ metadata: {} });
    await expect(
      deleteVm(del({ idempotency_key: "expire:x" })),
    ).rejects.toThrow(/reserved/);
    expect(vmUpdates).toEqual([]);
    expect(events).toEqual([]);
    expect(work).toEqual([]);
  });

  it("passes the choice on to the VM's owning bay", async () => {
    mockRoute.mockClear();
    await deleteVm(del({ cloud_home: "delete" }));
    expect(mockRoute).toHaveBeenCalledWith(
      "deleteVm",
      del({ cloud_home: "delete" }),
    );
  });
});

describe("the owner's kept cloud /home volumes", () => {
  const kept = {
    id: VOLUME,
    role: "home",
    state: "kept",
    owning_bay_id: "bay-0",
    vm_id: VM_ID,
    vm_name: "gpu-box",
    detached_at: new Date("2026-12-17T10:00:00Z"),
    last_save_at: new Date("2026-12-17T09:45:00Z"),
    created_at: new Date("2026-12-01T00:00:00Z"),
    delete_requested_at: null,
    cleanup_error: "1 object(s) still in storage",
    expires_at: new Date("2027-06-15T00:00:00Z"),
    renew_days: 180,
  };

  it("lists only safe fields", async () => {
    mockListOwner.mockResolvedValueOnce([kept]);
    const [listed] = await listCloudVolumes({ account_id: ACCOUNT });
    // one page (no cursor: the first), all fields safe
    expect(mockListOwner).toHaveBeenCalledWith(ACCOUNT, {});
    expect(listed).toEqual({
      id: VOLUME,
      role: "home",
      state: "kept",
      owning_bay_id: "bay-0",
      vm_id: VM_ID,
      vm_name: "gpu-box",
      detached_at: kept.detached_at,
      last_save_at: kept.last_save_at,
      created_at: kept.created_at,
      delete_requested_at: null,
      cleanup_waiting: false,
      expires_at: kept.expires_at,
      renew_days: 180,
    });
  });

  it("passes the page and a lookup by id on, and refuses an invalid id", async () => {
    mockListOwner.mockResolvedValueOnce([]);
    await listCloudVolumes({
      account_id: ACCOUNT,
      after: "2026-12-01T00:00:00.000000|" + VOLUME,
      limit: 10,
    });
    expect(mockListOwner).toHaveBeenLastCalledWith(ACCOUNT, {
      after: "2026-12-01T00:00:00.000000|" + VOLUME,
      limit: 10,
    });
    mockListOwner.mockResolvedValueOnce([]);
    await listCloudVolumes({ account_id: ACCOUNT, id: VOLUME });
    expect(mockListOwner).toHaveBeenLastCalledWith(ACCOUNT, { id: VOLUME });
    await expect(
      listCloudVolumes({ account_id: ACCOUNT, id: "not-a-uuid" }),
    ).rejects.toThrow(/invalid cloud volume id/);
  });

  it("renewing one needs fresh auth, is the owner's only, and returns the new list", async () => {
    mockFreshAuth.mockRejectedValueOnce(new Error("fresh auth required"));
    await expect(
      renewCloudVolume({
        account_id: ACCOUNT,
        id: VOLUME,
        idempotency_key: "r",
      }),
    ).rejects.toThrow(/fresh auth/);
    expect(mockRenewKept).not.toHaveBeenCalled();

    mockListOwner.mockResolvedValueOnce([kept]);
    const list = await renewCloudVolume({
      account_id: ACCOUNT,
      id: VOLUME,
      idempotency_key: "r",
    });
    expect(mockRenewKept).toHaveBeenCalledWith({
      id: VOLUME,
      owner_account_id: ACCOUNT,
      idempotency_key: "r",
    });
    expect(list[0].expires_at).toEqual(kept.expires_at);

    mockRenewKept.mockResolvedValueOnce({ found: false });
    await expect(
      renewCloudVolume({
        account_id: ACCOUNT,
        id: VOLUME,
        idempotency_key: "r",
      }),
    ).rejects.toThrow(/not found/);
    await expect(
      renewCloudVolume({
        account_id: ACCOUNT,
        id: "not-a-uuid",
        idempotency_key: "r",
      }),
    ).rejects.toThrow(/invalid/);
  });

  it("deleting one needs fresh auth, is the owner's only, and returns the new list", async () => {
    mockFreshAuth.mockRejectedValueOnce(new Error("fresh auth required"));
    await expect(
      deleteCloudVolume({
        account_id: ACCOUNT,
        id: VOLUME,
        idempotency_key: "d",
      }),
    ).rejects.toThrow(/fresh auth/);
    expect(mockDeleteKept).not.toHaveBeenCalled();

    mockListOwner.mockResolvedValueOnce([
      { ...kept, state: "deleting", delete_requested_at: new Date() },
    ]);
    const list = await deleteCloudVolume({
      account_id: ACCOUNT,
      id: VOLUME,
      idempotency_key: "d",
    });
    expect(mockDeleteKept).toHaveBeenCalledWith({
      id: VOLUME,
      owner_account_id: ACCOUNT,
      idempotency_key: "d",
    });
    expect(list[0].state).toBe("deleting");
    expect(list[0].cleanup_waiting).toBe(true);

    mockDeleteKept.mockResolvedValueOnce({ found: false, shredded: false });
    await expect(
      deleteCloudVolume({
        account_id: ACCOUNT,
        id: VOLUME,
        idempotency_key: "d",
      }),
    ).rejects.toThrow(/not found/);
    await expect(
      deleteCloudVolume({
        account_id: ACCOUNT,
        id: "not-a-uuid",
        idempotency_key: "d",
      }),
    ).rejects.toThrow(/invalid/);
  });
});
