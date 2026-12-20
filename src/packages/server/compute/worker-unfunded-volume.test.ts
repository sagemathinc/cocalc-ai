/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Stop first, never delete first (William, Dec 18 2026): an unfunded volume
// (a provider disk, e.g. a VM's /home volume) is recorded and alerted on, but
// never deleted automatically, however long it stays unfunded. Phase 2's
// cushion rule decides deletion.

const volumeUpdates: any[] = [];
const work: any[] = [];
let volumes: any[] = [];

jest.mock("./volume-db", () => ({
  ...jest.requireActual("./volume-db"),
  listComputeVolumesForInventory: async () => volumes,
  updateComputeVolume: async (id: string, patch: any) => {
    volumeUpdates.push({ id, patch });
    return { ...volumes.find((v) => v.id === id), ...patch };
  },
  // (the sweep writes only the enforcement state, on the current row)
  setComputeVolumeBillingEnforcement: async (id: string, enforcement: any) => {
    volumeUpdates.push({ id, patch: { metadata: { billing: { enforcement } } } });
  },
}));
jest.mock("./db", () => ({
  ...jest.requireActual("./db"),
  enqueueComputeWork: async (w: any) => {
    work.push(w);
  },
}));
jest.mock("./config", () => ({
  ...jest.requireActual("./config"),
  getComputeVmConfig: async () => ({
    unfunded_volume_delete_days: 7,
    unfunded_volume_max_exposure_usd: 10,
  }),
}));
jest.mock("./contract", () => ({
  ...jest.requireActual("./contract"),
  isComputeVolumeV2: () => true,
}));
jest.mock("@cocalc/server/project-host/admission", () => ({
  getDedicatedHostPolicySnapshotForAccount: async () => ({}),
  applyDedicatedHostFundingModeOverride: (s: any) => s,
  // the owner's lane isn't allowed: unfunded
  selectDedicatedHostFundingLane: () => "none",
}));
jest.mock("@cocalc/server/messages/admin-alert", () => ({
  __esModule: true,
  default: jest.fn(),
}));

import { enforceComputeVolumeFunding } from "./worker";

it("a detached volume unfunded long past the old deletion threshold is kept", async () => {
  const long = new Date(Date.now() - 60 * 86_400_000).toISOString();
  volumes = [
    {
      id: "vol-1",
      name: "home",
      owner_account_id: "owner-1",
      funding_mode: "account-prepaid",
      size_gb: 100,
      attached_vm_id: null,
      attachment_state: "detached",
      metadata: {
        billing: {
          rate: { hourly_cost_usd: "1.00" },
          enforcement: {
            state: "unfunded",
            first_detected_at: long,
            delete_after: long,
          },
        },
      },
    },
  ];
  await enforceComputeVolumeFunding();
  for (const { patch } of volumeUpdates) {
    expect(patch.desired_state).not.toBe("deleted");
    expect(patch.state).not.toBe("deleting");
  }
  expect(work.filter((w) => w.action === "delete_volume")).toEqual([]);
  // (still recorded as unfunded)
  expect(volumeUpdates[0].patch.metadata.billing.enforcement.state).toBe(
    "unfunded",
  );
});
