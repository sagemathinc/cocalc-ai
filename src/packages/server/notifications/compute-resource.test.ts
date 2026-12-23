/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

const createGraph = jest.fn(async () => undefined);

jest.mock("@cocalc/database/postgres/account-rehome-fence", () => ({
  withAccountRehomeWriteFence: async ({ fn }: any) =>
    fn({ query: async () => ({ rows: [] }) }),
}));
jest.mock("@cocalc/database/postgres/notifications-core", () => ({
  createNotificationEventGraphInTransaction: (...args: any[]) =>
    (createGraph as any)(...args),
}));
jest.mock("@cocalc/server/bay-config", () => ({
  getConfiguredBayId: () => "bay-0",
}));

import { receiveComputeResourceNotice } from "./compute-resource";

const notice = {
  id: "11111111-1111-4111-8111-111111111111",
  account_id: "22222222-2222-4222-8222-222222222222",
  resource_id: "33333333-3333-4333-8333-333333333333",
  resource_kind: "vm" as const,
  resource_name: "gpu-box",
  action: "stop" as const,
  phase: "completed" as const,
  observed_at: "2026-11-05T12:00:00.000Z",
};

describe("compute resource notices", () => {
  beforeEach(() => createGraph.mockClear());

  it("explains a Nebius Spot price stop (#684)", async () => {
    await receiveComputeResourceNotice({
      ...notice,
      reason: "spot_price_above_max",
    });
    const body = (createGraph.mock.calls[0] as any)[0].input.payload_json
      .body_markdown;
    expect(body).toContain("spot price rose above this Spot VM's price cap");
    expect(body).toContain("Standard");
  });

  it("keeps the plain stop text without a reason", async () => {
    await receiveComputeResourceNotice(notice);
    const body = (createGraph.mock.calls[0] as any)[0].input.payload_json
      .body_markdown;
    expect(body).not.toContain("spot price");
  });

  const scheduled = {
    ...notice,
    action: "delete" as const,
    phase: "scheduled" as const,
    delete_at: "2026-12-05T12:34:56.000Z",
  };

  it("tells the student and the instructor when a course's disk is deleted", async () => {
    for (const recipient of ["student", "instructor"] as const)
      await receiveComputeResourceNotice({ ...scheduled, recipient });
    const [student, instructor] = createGraph.mock.calls.map(
      ([arg]: any) => arg.input.payload_json,
    );
    for (const { title, body_markdown } of [student, instructor]) {
      expect(title).toContain("gpu-box");
      expect(body_markdown).toContain("keeps it until 2026-12-05 12:34 UTC");
      expect(body_markdown).toContain("add credit to the course allowance");
    }
    expect(student.body_markdown).toContain("move it to your own funding");
    expect(student.action_link).toBe("/hosts?tab=vms");
    // nobody chooses which disk goes if the credit is enough for some
    expect(instructor.body_markdown).toContain(
      "those with the earliest date are deleted first",
    );
    expect(instructor.body_markdown).toContain("doesn't hold up the others");
    // it isn't in the instructor's list of VMs
    expect(instructor.action_link).toBeUndefined();
    expect(instructor.body_markdown).not.toContain("your own funding");
  });

  it("offers only support for a disk that never had a course reservation", async () => {
    for (const recipient of ["student", "instructor"] as const) {
      await receiveComputeResourceNotice({
        ...scheduled,
        recipient,
        no_reservation: true,
      });
      const { body_markdown } = (createGraph.mock.lastCall as any)[0].input
        .payload_json;
      expect(body_markdown).toContain("keeps it until 2026-12-05 12:34 UTC");
      expect(body_markdown).toContain("contact support");
      expect(body_markdown).not.toMatch(/add credit|move it to/);
    }
  });

  it("rejects a scheduled deletion without date or recipient, and these for anything else", async () => {
    const recipient = "student" as const;
    for (const bad of [
      scheduled,
      { ...scheduled, recipient: "admin" },
      { ...scheduled, recipient, delete_at: undefined },
      { ...scheduled, recipient, delete_at: "soon" },
      { ...scheduled, recipient, action: "stop" },
      { ...notice, recipient },
      { ...notice, delete_at: scheduled.delete_at },
      { ...notice, no_reservation: true },
    ])
      await expect(receiveComputeResourceNotice(bad as any)).rejects.toThrow(
        "Invalid resource notice",
      );
    expect(createGraph).not.toHaveBeenCalled();
  });

  it("rejects unknown reasons and reasons on other actions", async () => {
    for (const bad of [
      { ...notice, reason: "other" },
      { ...notice, action: "delete", reason: "spot_price_above_max" },
      {
        ...notice,
        resource_kind: "volume",
        action: "delete",
        reason: "spot_price_above_max",
      },
    ]) {
      await expect(receiveComputeResourceNotice(bad as any)).rejects.toThrow(
        "Invalid resource notice",
      );
    }
    expect(createGraph).not.toHaveBeenCalled();
  });
});
