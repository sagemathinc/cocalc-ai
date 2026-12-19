/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Stop first, never delete first: a volume deletion the system decided
// before stop-first (unfunded, course storage ended) is cancelled by the
// worker whichever work reaches the volume first, a delete_volume job or an
// ordinary reconcile. An owner's deletion goes on.

let volume: any;
let attachedVm: any;
let legacy = false;
const deleteProviderComputeVolume = jest.fn(async () => undefined);

jest.mock("./volume-db", () => ({
  ...jest.requireActual("./volume-db"),
  getComputeVolumeById: async () => volume,
  updateComputeVolume: async (_id: string, patch: any) => {
    volume = { ...volume, ...patch };
    return volume;
  },
  appendComputeVolumeEvent: async () => undefined,
}));
jest.mock("./db", () => ({
  ...jest.requireActual("./db"),
  enqueueComputeWork: async () => undefined,
  getComputeVmById: async () => attachedVm,
  // (the provenance query, against this mock)
  decideVolumeDeletion: async (id: string) => {
    if (volume.id !== id || volume.desired_state !== "deleted")
      return { decision: "keep", reverted: false };
    if (legacy) {
      volume = { ...volume, desired_state: "ready", state: "ready" };
      return { decision: "keep", reverted: true };
    }
    return { decision: "delete", row: volume };
  },
}));
jest.mock("./contract", () => ({
  ...jest.requireActual("./contract"),
  isComputeVolumeV2: () => true,
}));
jest.mock("./provider", () => ({
  ...jest.requireActual("./provider"),
  deleteProviderComputeVolume: (...a: any[]) =>
    (deleteProviderComputeVolume as any)(...a),
}));
jest.mock("./work-lease", () => ({
  ...jest.requireActual("./work-lease"),
  renewCurrentComputeWorkLease: async () => undefined,
}));

import { handleComputeWork, RetryableComputeWorkError } from "./worker";

const work = (action: string, key: string) =>
  handleComputeWork({
    id: "w-1",
    resource_kind: "volume",
    resource_id: volume.id,
    action,
    idempotency_key: key,
  } as any);

function deletedVolume() {
  return {
    id: "33333333-3333-4333-8333-333333333333",
    name: "data",
    owner_account_id: "22222222-2222-4222-8222-222222222222",
    provider: "gcp",
    state: "deleting",
    desired_state: "deleted",
    attached_vm_id: null,
    attachment_state: "detached",
    metadata: {},
  };
}

beforeEach(() => {
  deleteProviderComputeVolume.mockClear();
  volume = deletedVolume();
  attachedVm = undefined;
});

it.each([
  [
    "its legacy delete_volume job",
    "delete_volume",
    "billing-delete-volume:x:t",
  ],
  ["an ordinary reconcile first", "reconcile_volume", "reconcile-1"],
])(
  "a legacy system deletion reached by %s: kept, never deleted",
  async (_what, action, key) => {
    legacy = true;
    await work(action, key).catch(() => undefined);
    expect(deleteProviderComputeVolume).not.toHaveBeenCalled();
    expect(volume.desired_state).toBe("ready");
  },
);

it("delete work for a volume not meant to be deleted: ignored", async () => {
  legacy = false;
  volume = { ...deletedVolume(), state: "ready", desired_state: "ready" };
  await work("delete_volume", "course-volume-delete:x:e").catch(
    () => undefined,
  );
  expect(deleteProviderComputeVolume).not.toHaveBeenCalled();
});

it("(control) an owner's deletion goes on", async () => {
  legacy = false;
  await work("delete_volume", "del-1").catch(() => undefined);
  expect(deleteProviderComputeVolume).toHaveBeenCalled();
});

// An account deletion deletes the account's VMs and volumes together: a
// volume still attached to a VM being deleted waits (retried), and is
// deleted once the VM released it, in either order.
describe("a volume attached to a VM being deleted", () => {
  const vmId = "44444444-4444-4444-8444-444444444444";
  it("is retried while the VM still holds it, not failed", async () => {
    legacy = false;
    volume = {
      ...deletedVolume(),
      attached_vm_id: vmId,
      attachment_state: "attached",
    };
    attachedVm = { id: vmId, desired_state: "deleted", state: "deleting" };
    await expect(
      work("delete_volume", "account-delete:x"),
    ).rejects.toBeInstanceOf(RetryableComputeWorkError);
    expect(deleteProviderComputeVolume).not.toHaveBeenCalled();
  });

  it("is deleted once the VM released it", async () => {
    legacy = false;
    // the VM was removed first: the volume was detached
    volume = deletedVolume();
    attachedVm = undefined;
    // (billing's close after the deletion isn't mocked here)
    await work("delete_volume", "account-delete:x").catch(() => undefined);
    expect(deleteProviderComputeVolume).toHaveBeenCalledTimes(1);
  });

  it("(control) a volume attached to a VM that is not being deleted is an error, not a retry", async () => {
    legacy = false;
    volume = {
      ...deletedVolume(),
      attached_vm_id: vmId,
      attachment_state: "attached",
    };
    attachedVm = { id: vmId, desired_state: "running", state: "ready" };
    const err = await work("delete_volume", "del-1").catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(RetryableComputeWorkError);
    expect(deleteProviderComputeVolume).not.toHaveBeenCalled();
  });
});
