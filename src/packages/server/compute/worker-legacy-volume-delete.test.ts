/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Stop first, never delete first: a volume deletion the system decided
// before stop-first (unfunded, course storage ended) is cancelled by the
// worker whichever work reaches the volume first, a delete_volume job or an
// ordinary reconcile (review on #1802, item 2). An owner's deletion goes on.

let volume: any;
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
  // (the provenance query, against this mock)
  revertLegacySystemVolumeDeletions: async ({ id }: { id: string }) => {
    if (!legacy || volume.id !== id || volume.desired_state !== "deleted")
      return [];
    volume = { ...volume, desired_state: "ready", state: "ready" };
    return [id];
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

import { handleComputeWork } from "./worker";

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
