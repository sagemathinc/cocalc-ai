/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Stop first, never delete first (William, Dec 18 2026): the end of a
// course's funding stops the VM (with the ordinary stop's final save) and
// keeps it; nothing here deletes it.

jest.mock("@cocalc/server/bay-config", () => ({
  getConfiguredBayId: () => "bay-0",
}));

import { enforceCourseVmFunding } from "./vm-funding";

function courseVm(overrides: any = {}) {
  const past = new Date(Date.now() - 3_600_000).toISOString();
  return {
    id: "vm-1",
    owner_account_id: "owner-1",
    owning_bay_id: "bay-0",
    instance_generation: 3,
    created_at: new Date(Date.now() - 86_400_000),
    desired_state: "running",
    stopped_at: null,
    metadata: {
      billing: {
        course_funding: {
          funding_epoch: "e1",
          binding: {
            resource_id: "vm-1",
            owner_account_id: "owner-1",
            owning_bay_id: "bay-0",
            resource_generation: 3,
            stop_at: past,
            storage_delete_at: past,
          },
        },
      },
    },
    ...overrides,
  } as any;
}

it("past the storage deadline, a running course VM is stopped, never deleted", async () => {
  expect(await enforceCourseVmFunding(courseVm())).toBe("stop");
});

it("past the storage deadline, a stopped course VM is kept as it is", async () => {
  expect(
    await enforceCourseVmFunding(
      courseVm({ desired_state: "stopped", stopped_at: new Date() }),
    ),
  ).toBeUndefined();
});
