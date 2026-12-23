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
