/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

const createGraph = jest.fn(async () => undefined);
let stored: object[] = [];

jest.mock("@cocalc/database/postgres/account-rehome-fence", () => ({
  withAccountRehomeWriteFence: async ({ fn }: any) =>
    fn({ query: async () => ({ rows: stored }) }),
}));
jest.mock("@cocalc/database/postgres/notifications-core", () => ({
  createNotificationEventGraphInTransaction: (...args: any[]) =>
    (createGraph as any)(...args),
}));
jest.mock("@cocalc/server/bay-config", () => ({
  getConfiguredBayId: () => "bay-0",
}));

import type { NoFundingReason } from "@cocalc/util/compute-unfunded-deletion";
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

  const cloud_drive = { gb: 4.25, usd_per_month: 0.2125 };
  const sent = () => (createGraph.mock.calls[0] as any)[0].input.payload_json;

  it("says what a stopped VM's cloud drive costs", async () => {
    await receiveComputeResourceNotice({ ...notice, cloud_drive });
    expect(sent().body_markdown).toContain(
      "still charged to your account: 4.3 GB, about $0.21 a month",
    );
    expect(sent().body_markdown).not.toContain("until deletion");
  });

  it.each(["requested", "completed"] as const)(
    "says what became of a deleted VM's cloud drive (%s)",
    async (phase) => {
      const bodies: string[] = [];
      for (const cloud_drive_is of ["deleted", "kept"] as const) {
        createGraph.mockClear();
        await receiveComputeResourceNotice({
          ...notice,
          phase,
          action: "delete",
          cloud_drive_is,
        });
        bodies.push(sent().body_markdown);
        expect(bodies.at(-1)).not.toContain("separate home volume");
        expect(bodies.at(-1)).not.toContain("$");
      }
      expect(bodies[0]).toContain("drive is deleted with it, with all files");
      expect(bodies[1]).toContain("`/home/user` is kept");
      expect(bodies[1]).not.toContain("with all files");
    },
  );

  it("says once that something isn't paid for, without a date", async () => {
    const unpaid = {
      ...notice,
      action: "delete" as const,
      phase: "unpaid" as const,
      no_funding: ["balance"] as NoFundingReason[],
    };
    for (const drive of [undefined, { gb: 0.01, usd_per_month: 0.0005 }]) {
      createGraph.mockClear();
      const receipt = await receiveComputeResourceNotice({
        ...unpaid,
        ...(drive ? { cloud_drive: drive } : {}),
      });
      expect(receipt).toEqual({ delivered_at: expect.any(String) });
      expect(sent().delete_at).toBeUndefined();
      expect(sent().body_markdown).toMatch(/still charged to your account/);
      expect(sent().body_markdown).not.toMatch(/until|will be deleted/);
      expect(sent().body_markdown.includes("less than $0.01 a month")).toBe(
        !!drive,
      );
    }
    for (const wrong of [
      { no_funding: [] },
      { no_funding: undefined },
      { delete_at: "2026-12-05T12:34:56.000Z" },
      { keep_days: 3 },
      { action: "stop" as const },
    ]) {
      await expect(
        receiveComputeResourceNotice({ ...unpaid, ...wrong }),
      ).rejects.toThrow();
    }
  });

  it("rejects a cloud drive without a size or a cost, or of anything but an owner's VM", async () => {
    for (const wrong of [
      { cloud_drive: { gb: NaN, usd_per_month: 1 } },
      { cloud_drive: { gb: 1, usd_per_month: -1 } },
      { cloud_drive: { gb: 1 } as any },
      { cloud_drive_is: "kept" as const, action: "stop" as const },
      { cloud_drive_is: "gone" as any, action: "delete" as const },
      {
        cloud_drive_is: "kept" as const,
        action: "delete" as const,
        resource_kind: "volume" as const,
      },
      {
        cloud_drive,
        resource_kind: "volume" as const,
        action: "delete" as const,
      },
    ]) {
      await expect(
        receiveComputeResourceNotice({ ...notice, ...wrong }),
      ).rejects.toThrow();
    }
    expect(createGraph).not.toHaveBeenCalled();
  });

  const courseDisk = {
    ...notice,
    action: "delete" as const,
    phase: "scheduled" as const,
    delete_at: "2026-12-05T12:34:56.000Z",
  };

  it("tells the student and the instructor when a course's disk is deleted", async () => {
    for (const recipient of ["student", "instructor"] as const)
      await receiveComputeResourceNotice({ ...courseDisk, recipient });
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
        ...courseDisk,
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
      courseDisk,
      { ...courseDisk, recipient: "admin" },
      { ...courseDisk, recipient, delete_at: undefined },
      { ...courseDisk, recipient, delete_at: "soon" },
      { ...courseDisk, recipient, action: "stop" },
      { ...notice, recipient },
      { ...notice, delete_at: courseDisk.delete_at },
      { ...notice, no_reservation: true },
      // (what belongs to one that the owner's own account can't pay for)
      { ...courseDisk, recipient, keep_days: 1 },
      { ...courseDisk, recipient, no_funding: ["balance"] },
      { ...courseDisk, recipient, reason: "no_funding" },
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

  const scheduled = {
    ...notice,
    action: "delete" as const,
    phase: "scheduled" as const,
    keep_days: 1,
    delete_at: "2026-11-08T12:00:00.000Z",
    no_funding: ["membership", "balance"] as NoFundingReason[],
  };
  const DAY = 24 * 60 * 60_000;
  beforeEach(() => {
    stored = [];
    jest.useFakeTimers({ now: new Date("2026-11-05T12:00:00.000Z") });
  });
  afterEach(() => jest.useRealTimers());
  const payload = () =>
    (createGraph.mock.calls[0] as any)[0].input.payload_json;

  it("says when a VM is deleted, and everything its owner has to do to keep it", async () => {
    expect(await receiveComputeResourceNotice(scheduled)).toEqual({
      delivered_at: "2026-11-05T12:00:00.000Z",
      delete_at: scheduled.delete_at,
    });
    expect(payload()).toMatchObject({
      title: "VM will be deleted: gpu-box",
      delete_at: scheduled.delete_at,
      lifecycle_action: "delete",
      lifecycle_phase: "scheduled",
    });
    const { body_markdown: body } = payload();
    expect(body).toContain("until 2026-11-08 12:00 UTC and then deletes it");
    expect(body).toMatch(/renew or upgrade your membership.*, and add credit/);
    expect(body).toContain("A separate home volume isn't deleted");
  });

  it("says when a home volume is deleted", async () => {
    await receiveComputeResourceNotice({
      ...scheduled,
      resource_kind: "volume",
      no_funding: ["limit"],
    });
    const { title, body_markdown: body } = payload();
    expect(title).toBe("Home volume will be deleted: gpu-box");
    expect(body).toContain("your membership's spending limit for VMs");
    expect(body).not.toContain("separate home volume");
  });

  it("counts from when it is stored, and has the same answer for the same notice", async () => {
    const now = Date.now();
    for (const [keep_days, delete_at, kept] of [
      [3, undefined, 3],
      [1, new Date(now + DAY / 2).toISOString(), 1],
      [1, new Date(now + 2 * DAY).toISOString(), 2],
    ] as const) {
      createGraph.mockClear();
      const receipt = await receiveComputeResourceNotice({
        ...scheduled,
        // (it can be sent long before)
        observed_at: "2026-11-01T12:00:00.000Z",
        keep_days,
        delete_at,
      });
      expect(receipt).toEqual({
        delivered_at: new Date(now).toISOString(),
        delete_at: new Date(now + kept * DAY).toISOString(),
      });
      const { created_at, payload_json } = (createGraph.mock.calls[0] as any)[0]
        .input;
      stored = [
        {
          target_account_id: scheduled.account_id,
          created_at,
          delete_at: payload_json.delete_at,
        },
      ];
      jest.setSystemTime(now + 10 * DAY);
      expect(
        await receiveComputeResourceNotice({ ...scheduled, keep_days }),
      ).toEqual(receipt);
      expect(createGraph).toHaveBeenCalledTimes(1);
      stored = [];
      jest.setSystemTime(now);
    }
  });

  it("rejects a scheduled deletion without a time or a reason, and these on others", async () => {
    for (const bad of [
      { ...scheduled, action: "stop" },
      { ...scheduled, keep_days: undefined },
      { ...scheduled, keep_days: 0 },
      { ...scheduled, delete_at: "soon" },
      { ...scheduled, no_funding: undefined },
      { ...scheduled, no_funding: [] },
      { ...scheduled, no_funding: ["other"] },
      { ...scheduled, reason: "no_funding" },
      { ...scheduled, no_reservation: true },
      { ...notice, delete_at: scheduled.delete_at },
      { ...notice, keep_days: 1 },
      { ...notice, no_funding: scheduled.no_funding },
    ]) {
      await expect(receiveComputeResourceNotice(bad as any)).rejects.toThrow(
        "Invalid resource notice",
      );
    }
    expect(createGraph).not.toHaveBeenCalled();
  });
});
