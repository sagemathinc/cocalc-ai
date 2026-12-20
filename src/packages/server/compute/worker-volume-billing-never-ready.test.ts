/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A volume that has never been ready has no disk to bill for: switching its
// funding mode opens no purchase session or site-funded interval. A ready
// volume still gets its billing.

let volumeRow: any;
const sessionsOpened: any[] = [];

jest.mock("./volume-db", () => ({
  ...jest.requireActual("./volume-db"),
  getComputeVolumeById: async () => volumeRow,
  updateComputeVolume: async (_id: string, patch: any) => {
    volumeRow = { ...volumeRow, ...patch };
    return volumeRow;
  },
  appendComputeVolumeEvent: async () => undefined,
}));
const providerCalls: string[] = [];
jest.mock("./provider", () => ({
  ...jest.requireActual("./provider"),
  deleteProviderComputeVolume: async () => {
    providerCalls.push("delete");
  },
  inspectProviderComputeVolume: async () => {
    providerCalls.push("inspect");
    return undefined;
  },
}));
jest.mock("./contract", () => ({
  ...jest.requireActual("./contract"),
  isComputeVolumeV2: () => true,
}));
const sessionsClosed: any[] = [];
jest.mock("@cocalc/server/project-host/spend", () => ({
  ...jest.requireActual("@cocalc/server/project-host/spend"),
  reconcileDedicatedHostPurchaseSessionForAccount: async (opts: any) => {
    sessionsOpened.push(opts);
  },
  closeDedicatedHostPurchaseSessionForAccount: async (opts: any) => {
    sessionsClosed.push(opts);
  },
}));

import { handleComputeWork } from "./worker";

function volume(ready: boolean, funding_mode = "site-funded") {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    name: "home",
    owner_account_id: "22222222-2222-4222-8222-222222222222",
    owning_bay_id: "bay-0",
    provider: "gcp",
    region: "us-central1",
    state: ready ? "ready" : "failed",
    desired_state: "ready",
    funding_mode,
    ready_at: ready ? new Date("2026-12-01T00:00:00Z") : null,
    deleted_at: null,
    metadata: {
      billing: {
        funding_mode,
        rate: {
          hourly_cost_usd: "0.01",
          pricing_snapshot: { version: 1, components: [] },
        },
      },
    },
  };
}

const switchTo = async (funding_mode: string) =>
  await handleComputeWork({
    id: "w",
    resource_kind: "volume",
    resource_id: volumeRow.id,
    action: "funding_transition",
    idempotency_key: `switch-${funding_mode}`,
    payload: { funding_mode },
  } as any);

beforeEach(() => {
  providerCalls.length = 0;
  sessionsOpened.length = 0;
  sessionsClosed.length = 0;
});

it.each(["site-funded", "account-postpaid"])(
  "a volume never ready, switched from %s to account funding: no purchase session is opened",
  async (from) => {
    volumeRow = volume(false, from);
    await switchTo("account-prepaid");
    expect(volumeRow.funding_mode).toBe("account-prepaid");
    // (and none from its site-funded lane: that would have been recorded in
    //  the database, which this test has none of)
    expect(sessionsOpened).toEqual([]);
  },
);

it("(control) a ready volume switched to account funding still opens its purchase session", async () => {
  volumeRow = volume(true, "account-postpaid");
  await switchTo("account-prepaid");
  expect(sessionsOpened).toHaveLength(1);
  expect(sessionsOpened[0]).toMatchObject({
    host_id: volumeRow.id,
    resource_kind: "compute-volume",
  });
});

it("a volume never ready: any session already open for it is closed, not reopened", async () => {
  volumeRow = volume(false, "account-postpaid");
  await switchTo("account-prepaid");
  expect(sessionsOpened).toEqual([]);
  expect(sessionsClosed.map((c) => c.host_id)).toContain(volumeRow.id);
});

it("late funding work on a deleted volume does nothing: no session opened, its funding mode not switched", async () => {
  volumeRow = {
    ...volume(true, "account-postpaid"),
    state: "deleted",
    desired_state: "deleted",
    deleted_at: new Date(),
  };
  await switchTo("account-prepaid");
  expect(sessionsOpened).toEqual([]);
  expect(volumeRow.funding_mode).toBe("account-postpaid");
});

it("a settled (deleted) volume that never became ready, after a funding switch and an interrupted settlement: its queued delete work closes any session and calls no provider", async () => {
  volumeRow = volume(false, "site-funded");
  await switchTo("account-prepaid");
  expect(sessionsOpened).toEqual([]);
  // (settled: deleted, its billing close interrupted; the delete work that
  //  the settlement queued in its transaction runs later)
  volumeRow = {
    ...volumeRow,
    state: "deleted",
    desired_state: "deleted",
    deleted_at: new Date(),
  };
  sessionsClosed.length = 0;
  await handleComputeWork({
    id: "w",
    resource_kind: "volume",
    resource_id: volumeRow.id,
    action: "delete_volume",
    idempotency_key: "settle-close-billing",
  } as any);
  expect(sessionsClosed.map((c) => c.host_id)).toContain(volumeRow.id);
  expect(sessionsOpened).toEqual([]);
  expect(providerCalls).toEqual([]);
});
