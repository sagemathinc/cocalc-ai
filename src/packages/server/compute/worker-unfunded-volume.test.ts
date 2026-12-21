/*
 * This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 * License: MS-RSL - see LICENSE.md for details
 */

// An unfunded personal volume past its deadline is deleted only through the
// guarded mark (detached, no VM, not deleted, checked in the update itself),
// and its delete work is queued only when that mark succeeded: a VM that
// reserved the volume after it was listed keeps it.

import { enforceComputeVolumeFunding } from "./worker";
import * as db from "./db";
import * as volumes from "./volume-db";
import { getComputeVmConfig } from "./config";
import {
  applyDedicatedHostFundingModeOverride,
  getDedicatedHostPolicySnapshotForAccount,
  selectDedicatedHostFundingLane,
} from "@cocalc/server/project-host/admission";

jest.mock("./db");
jest.mock("./provider");
jest.mock("./config");
jest.mock("./volume-db");
jest.mock("./project-access");
jest.mock("../cloud/dns");
jest.mock("./orphans");
jest.mock("./schema", () => ({
  __esModule: true,
  default: jest.fn(async () => undefined),
}));
jest.mock("./funding/vm-funding");
jest.mock("./funding/volume-funding");
jest.mock("@cocalc/server/project-host/admission");
jest.mock("@cocalc/server/messages/admin-alert", () => ({
  __esModule: true,
  default: jest.fn(async () => undefined),
}));
jest.mock("@cocalc/database/pool", () => ({
  __esModule: true,
  default: jest.fn(),
  withSessionAdvisoryLock: jest.fn(async ({ fn }) => fn()),
}));

function unfundedVolume() {
  return {
    id: "vol",
    name: "home",
    role: "home",
    funding_mode: "account-prepaid",
    owner_account_id: "owner",
    project_id: "project",
    size_gb: 10,
    attached_vm_id: null,
    attachment_state: "detached",
    metadata: {
      billing: {
        rate: { hourly_cost_usd: "0.01" },
        enforcement: {
          state: "unfunded",
          first_detected_at: "2026-09-01T00:00:00.000Z",
          delete_after: "2026-09-08T00:00:00.000Z",
        },
      },
    },
  } as any;
}

beforeEach(() => {
  jest.resetAllMocks();
  jest
    .mocked(volumes.listComputeVolumesForInventory)
    .mockResolvedValue([unfundedVolume()]);
  jest.mocked(getComputeVmConfig).mockResolvedValue({
    unfunded_volume_delete_days: 7,
    unfunded_volume_max_exposure_usd: 1000,
  } as any);
  jest
    .mocked(getDedicatedHostPolicySnapshotForAccount)
    .mockResolvedValue({} as any);
  jest
    .mocked(applyDedicatedHostFundingModeOverride)
    .mockImplementation((s) => s);
  // the account has no usable lane: the volume is unfunded
  jest.mocked(selectDedicatedHostFundingLane).mockReturnValue(null as any);
});

it("a volume reserved after it was listed is kept: nothing is queued", async () => {
  jest.mocked(volumes.markComputeVolumeDeleting).mockResolvedValue(undefined);
  await enforceComputeVolumeFunding();
  expect(volumes.markComputeVolumeDeleting).toHaveBeenCalledWith("vol");
  expect(db.enqueueComputeWork).not.toHaveBeenCalled();
  for (const [, patch] of jest.mocked(volumes.updateComputeVolume).mock.calls) {
    expect(patch).not.toHaveProperty("desired_state");
    expect(patch).not.toHaveProperty("state");
  }
});

it("a volume still free is marked and its delete work queued", async () => {
  jest
    .mocked(volumes.markComputeVolumeDeleting)
    .mockResolvedValue({ id: "vol", state: "deleting" } as any);
  await enforceComputeVolumeFunding();
  expect(db.enqueueComputeWork).toHaveBeenCalledWith(
    expect.objectContaining({
      resource_kind: "volume",
      resource_id: "vol",
      action: "delete_volume",
    }),
  );
});

it("a volume listed as attached is never marked", async () => {
  jest
    .mocked(volumes.listComputeVolumesForInventory)
    .mockResolvedValue([
      {
        ...unfundedVolume(),
        attached_vm_id: "vm",
        attachment_state: "attached",
      },
    ]);
  await enforceComputeVolumeFunding();
  expect(volumes.markComputeVolumeDeleting).not.toHaveBeenCalled();
  expect(db.enqueueComputeWork).not.toHaveBeenCalled();
});
