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
// (the provider: a disk observed at the sizes the test sets, resized on
//  request)
let observedSizes: number[] = [];
const resizes: number[] = [];
const providerCalls: string[] = [];
jest.mock("./provider", () => ({
  ...jest.requireActual("./provider"),
  inspectProviderComputeVolume: async () => {
    providerCalls.push("inspect");
    return observedSizes.length
      ? { size_gb: observedSizes.shift(), users: [] }
      : undefined;
  },
  resizeProviderComputeVolume: async (v: any) => {
    providerCalls.push("resize");
    resizes.push(v.desired_size_gb);
  },
  deleteProviderComputeVolume: async () => {
    providerCalls.push("delete");
  },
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
    role: "home",
    size_gb: 50,
    desired_size_gb: 50,
    attached_vm_id: null,
    attachment_state: "detached",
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
  observedSizes = [];
  resizes.length = 0;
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

it("a volume never ready, its funding switched to the mode it already has (a retry): the guard closes its session (exactly once) and opens none", async () => {
  volumeRow = volume(false, "account-prepaid");
  await switchTo("account-prepaid");
  expect(sessionsOpened).toEqual([]);
  expect(sessionsClosed.map((c) => c.host_id)).toEqual([volumeRow.id]);
});

it("a disk found at 50 GB for a volume never ready, desired 60: the confirmed resize makes it ready (ready_at set now), and its billing opens exactly once across two reconciles", async () => {
  volumeRow = { ...volume(false, "account-prepaid"), desired_size_gb: 60 };
  const reconcile = async () =>
    await handleComputeWork({
      id: "w",
      resource_kind: "volume",
      resource_id: volumeRow.id,
      action: "reconcile_volume",
      idempotency_key: `reconcile-${Math.random()}`,
    } as any);
  const before = Date.now();
  observedSizes = [50];
  await reconcile();
  expect(resizes).toEqual([60]);
  expect(volumeRow.state).toBe("ready");
  expect(new Date(volumeRow.ready_at).valueOf()).toBeGreaterThanOrEqual(before);
  observedSizes = [60];
  await reconcile();
  expect(sessionsOpened).toHaveLength(1);
  // (billing starts when it became ready: not backdated)
  expect(
    new Date(sessionsOpened[0].started_at).valueOf(),
  ).toBeGreaterThanOrEqual(before);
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
  providerCalls.length = 0;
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
