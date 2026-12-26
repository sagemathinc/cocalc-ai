/*
 * This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 * License: MS-RSL - see LICENSE.md for details
 */

// A volume's account purchases cover each moment once: when its terms change
// (a funding switch, a new rate or pricing snapshot), the open purchase ends
// and the next begins at the change, never at ready_at, kept across retries
// and across stale snapshot writes. Real resize API, worker, spend and
// purchases on PGlite; only the provider, the price quote, the fresh-auth
// check and owner routing are mocked.

import { AsyncResource } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import getPool from "@cocalc/database/pool";
import { before, after } from "@cocalc/server/test";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import {
  closeDeletedComputeVolumeBilling,
  enforceComputeVolumeFunding,
  enqueueVolumeBillingFollowUps,
  handleComputeWork,
  processComputeWorkWithLease,
} from "../worker";
import { runWithComputeWorkLease } from "../work-lease";
import { ComputeWorkLeaseLostError } from "../work-lease";
import { RetryableComputeWorkError } from "../worker";
import { beginComputeVolumeFundingTransition } from "../volume-db";
import * as computeDb from "../db";
import * as volumeDb from "../volume-db";
import adminAlert from "@cocalc/server/messages/admin-alert";
import * as spend from "@cocalc/server/project-host/spend";
import {
  getComputeVolumeById,
  requestComputeVolumeSize,
  updateComputeVolume,
} from "../volume-db";
import {
  deleteProviderComputeVolume,
  ensureProviderComputeVolume,
  inspectProviderComputeVolume,
  resizeProviderComputeVolume,
} from "../provider";
import {
  resizeVolume,
  setVolumeFundingMode,
} from "@cocalc/server/conat/api/compute";
import {
  estimateDedicatedHostRate,
  reconcileDedicatedHostPurchaseSessionForAccount,
} from "@cocalc/server/project-host/spend";

jest.setTimeout(60_000);

jest.mock("@cocalc/server/project-host/admission", () => ({
  ...require("./__tests__/policy-source").mockPolicySource(),
  // (the owner may resize: admission isn't what is tested here)
  assertDedicatedHostAdmissionForAccount: async () => undefined,
  getDedicatedHostPolicySnapshotForAccount: async () => ({}),
  applyDedicatedHostFundingModeOverride: (snapshot: any) => snapshot,
  selectDedicatedHostFundingLane: () => "prepaid",
}));
jest.mock("@cocalc/database/settings/server-settings", () => ({
  getServerSettings: async () => ({}),
}));
jest.mock("@cocalc/server/messages/admin-alert", () => ({
  __esModule: true,
  default: jest.fn(async () => true),
}));
jest.mock("@cocalc/server/bay-directory", () => ({
  resolveAccountHomeBay: async () => ({
    home_bay_id: require("@cocalc/server/bay-config").getConfiguredBayId(),
  }),
}));
jest.mock("@cocalc/server/project-host/spend", () => {
  const actual = jest.requireActual("@cocalc/server/project-host/spend");
  return {
    ...actual,
    estimateDedicatedHostRate: jest.fn(),
    // (the real one, replaceable per test)
    closeDedicatedHostPurchaseSessionForAccount: jest.fn((...args: any[]) =>
      actual.closeDedicatedHostPurchaseSessionForAccount(...args),
    ),
    reconcileDedicatedHostPurchaseSessionForAccount: jest.fn((...args: any[]) =>
      actual.reconcileDedicatedHostPurchaseSessionForAccount(...args),
    ),
  };
});
jest.mock("@cocalc/server/compute/owner-resource-mutation", () => ({
  ...jest.requireActual("@cocalc/server/compute/owner-resource-mutation"),
  routeComputeOwnerMutation: async () => undefined,
  requireComputeOwnerFreshAuth: async () => undefined,
}));
jest.mock("../config", () => ({
  ...jest.requireActual("../config"),
  getComputeVmConfig: async () => ({
    environment: "development",
    mode: "enabled",
    max_volume_gb: 1024,
    unfunded_volume_delete_days: 7,
    unfunded_volume_max_exposure_usd: 10,
    max_volumes_per_account: 10,
  }),
}));
jest.mock("../provider", () => ({
  ensureProviderComputeVolume: jest.fn(),
  inspectProviderComputeVolume: jest.fn(),
  resizeProviderComputeVolume: jest.fn(),
  deleteProviderComputeVolume: jest.fn(),
  detachProviderComputeHomeVolume: jest.fn(),
  ensureProviderComputePublicAddress: jest.fn(async () => {
    throw new Error("no address yet");
  }),
}));

beforeAll(async () => await before({ noConat: true }), 60_000);
afterAll(async () => {
  // (a real worker in a later suite on the same database would bill them)
  await getPool().query("DELETE FROM compute_resource_work");
  await getPool().query("DELETE FROM compute_volumes");
  await after();
});
beforeEach(() => {
  jest.clearAllMocks();
  disks.clear();
  (ensureProviderComputeVolume as jest.Mock).mockImplementation(async (v) => {
    if (!disks.has(v.id)) disks.set(v.id, v.desired_size_gb);
    return { size_gb: disks.get(v.id), users: [] };
  });
  (inspectProviderComputeVolume as jest.Mock).mockImplementation(async (v) => ({
    size_gb: disks.get(v.id) ?? 10,
    users: [],
  }));
  (resizeProviderComputeVolume as jest.Mock).mockImplementation(async (v) => {
    disks.set(v.id, v.desired_size_gb);
  });
});

// (the provider's disks, by volume: 10 GB until resized)
const disks = new Map<string, number>();

const HOUR = 3600_000;
const snapshot = (version: number) => ({ version, components: [] });
const rate = (hourly: string, version = 1) => ({
  hourly_cost_usd: hourly,
  pricing_snapshot: snapshot(version),
});

/** A volume ready `readyHoursAgo` hours ago, at 0.36/h. */
async function volume(
  funding_mode: "account-prepaid" | "account-postpaid" | "site-funded",
  readyAt: Date = new Date(Date.now() - 4 * HOUR),
) {
  const owner = randomUUID();
  const id = randomUUID();
  await getPool().query("INSERT INTO accounts (account_id) VALUES ($1)", [
    owner,
  ]);
  await getPool().query(
    "INSERT INTO purchases (account_id,cost,service,time) VALUES ($1,-100,'credit',NOW())",
    [owner],
  );
  await getPool().query(
    `INSERT INTO compute_volumes (id,name,owner_account_id,owning_bay_id,provider,region,zone,role,funding_mode,provider_disk_id,
      size_gb,desired_size_gb,effective_size_gb,state,desired_state,attachment_state,attachment_generation,created_at,
      ready_at,billing_updated_at,metadata)
     VALUES ($1,'home',$2,$3,'gcp','us-central1','us-central1-a','home',$4,'cocalc-vol-p',10,10,10,'ready','ready','detached',0,$5,
      $5,$5,$6)`,
    [
      id,
      owner,
      getConfiguredBayId(),
      funding_mode,
      readyAt,
      JSON.stringify({ billing: { funding_mode, rate: rate("0.36") } }),
    ],
  );
  return { id, owner };
}

const work = (id: string, action: string, payload = {}) =>
  handleComputeWork({
    resource_kind: "volume",
    resource_id: id,
    action,
    payload,
  } as any);

// (the volume's billing reconciled as it is: opens the first purchase)
const reconcile = (id: string, funding_mode: string) =>
  work(id, "funding_transition", { funding_mode });
// (a switch the owner requested: marked pending, as the API does, then its
//  work run)
const switchTo = async (id: string, funding_mode: string) => {
  expect(
    await beginComputeVolumeFundingTransition(id, funding_mode),
  ).toBeTruthy();
  return await work(id, "funding_transition", { funding_mode });
};

/** A resize through the real API at the quoted rate, then its queued work
 * run (as the worker would). */
async function resize(
  id: string,
  owner: string,
  size_gb: number,
  r: Record<string, any>,
) {
  (estimateDedicatedHostRate as jest.Mock).mockResolvedValueOnce(r);
  await resizeVolume({
    account_id: owner,
    id_or_name: id,
    size_gb,
    idempotency_key: randomUUID(),
  } as any);
  return await runQueued(id);
}

/** Runs the volume's queued work, in order; returns how many ran. */
/** Runs the volume's queued work as the worker does (claimed, under its
 * lease, through the leased processor, so its follow-ups are queued too),
 * until none is left. Returns the actions run, in order. */
async function runQueued(id: string, rounds = 10) {
  const ran: string[] = [];
  for (let round = 0; round < rounds; round++) {
    const { rows } = await getPool().query(
      `UPDATE compute_resource_work
          SET state='in_progress', attempt=attempt+1, locked_by='worker-1', locked_at=NOW()
        WHERE resource_id=$1 AND state='queued'
        RETURNING id, action, idempotency_key, payload, attempt`,
      [id],
    );
    if (!rows.length) break;
    for (const w of rows) {
      ran.push(w.action);
      const lease = { id: w.id, worker_id: "worker-1", attempt: w.attempt };
      await runWithComputeWorkLease(lease, () =>
        processComputeWorkWithLease(
          {
            ...lease,
            resource_kind: "volume",
            resource_id: id,
            action: w.action,
            idempotency_key: w.idempotency_key,
            payload: w.payload ?? {},
          } as any,
          "worker-1",
        ),
      );
    }
  }
  return ran;
}

/** The current size at another rate, as the resize API writes it. */
async function reprice(id: string, r: Record<string, any>) {
  const { size_gb } = (await getComputeVolumeById(id))!;
  await requestComputeVolumeSize(id, { size_gb, rate: r });
}

/** A rate change that took effect `hoursAgo` hours ago (as the API's write,
 * moved back in time). */
async function rateChangedAgo(
  id: string,
  r: Record<string, any>,
  hoursAgo: number,
) {
  await reprice(id, r);
  await getPool().query(
    `UPDATE compute_volumes SET size_gb=size_gb+10, desired_size_gb=size_gb+10,
       metadata=jsonb_set(metadata,'{billing,rate_since}',to_jsonb((NOW() - make_interval(hours => $2))::timestamptz))
     WHERE id=$1`,
    [id, hoursAgo],
  );
}

/** The volume's purchases in order: their periods relative to now, in
 * seconds before now (null while open), and their costs. */
async function purchases(id: string) {
  const { rows } = await getPool().query(
    `SELECT cost::float AS cost, cost_per_hour::float AS rate,
            description->>'funding_lane' AS lane,
            EXTRACT(EPOCH FROM (NOW()::timestamp - period_start))::float AS start_ago,
            EXTRACT(EPOCH FROM (NOW()::timestamp - period_end))::float AS end_ago
       FROM purchases WHERE service='dedicated-host' AND description->>'host_id'=$1
      ORDER BY id`,
    [id],
  );
  return rows;
}

/** No moment is in two purchases: each starts no earlier than the last
 * ended. */
function expectNoOverlap(rows: any[]) {
  for (let i = 1; i < rows.length; i++) {
    expect(rows[i - 1].end_ago).not.toBeNull();
    expect(rows[i].start_ago).toBeLessThanOrEqual(rows[i - 1].end_ago + 0.001);
  }
}

const near = (seconds: number, expected: number, slack = 30) => {
  expect(seconds).toBeGreaterThan(expected - slack);
  expect(seconds).toBeLessThan(expected + slack);
};

describe("a rate change re-rates only from the change (through the resize API)", () => {
  it("resize up (0.36/h to 0.72/h after 4 h): 1.44 for the first 4 h, the new rate from the change", async () => {
    const { id, owner } = await volume("account-prepaid");
    await reconcile(id, "account-prepaid");
    expect(await resize(id, owner, 20, rate("0.72"))).toEqual([
      "resize_volume",
    ]);
    const rows = await purchases(id);
    expect(rows).toHaveLength(2);
    near(rows[0].start_ago, 4 * 3600);
    near(rows[0].end_ago, 0);
    expect(rows[0].cost).toBeCloseTo(1.44, 2);
    expect(rows[1]).toMatchObject({ rate: 0.72, cost: null, end_ago: null });
    near(rows[1].start_ago, 0);
    expectNoOverlap(rows);
  });

  it("the same size at a new rate (a fresh 0.18/h quote): billing work is queued, and the new rate applies from the change", async () => {
    const { id, owner } = await volume("account-prepaid");
    await reconcile(id, "account-prepaid");
    expect(await resize(id, owner, 10, rate("0.18"))).toEqual([
      "resize_volume",
    ]);
    const rows = await purchases(id);
    expect(rows).toHaveLength(2);
    expect(rows[0].cost).toBeCloseTo(1.44, 2);
    expect(rows[1]).toMatchObject({ rate: 0.18, cost: null });
    near(rows[1].start_ago, 0);
    expectNoOverlap(rows);
  });

  it("the same size, rate and snapshot again: nothing changes and nothing is queued", async () => {
    const { id, owner } = await volume("account-prepaid");
    await reconcile(id, "account-prepaid");
    const before = (await getComputeVolumeById(id))!.metadata.billing;
    // (the same rate written with more decimals is still the same rate)
    expect(await resize(id, owner, 10, rate("0.360000"))).toEqual([]);
    expect((await getComputeVolumeById(id))!.metadata.billing.rate_since).toBe(
      before.rate_since,
    );
    expect(await purchases(id)).toHaveLength(1);
  });

  it("a new pricing snapshot at the same rate: the open purchase is closed at the change, not zeroed", async () => {
    const { id, owner } = await volume("account-prepaid");
    await reconcile(id, "account-prepaid");
    await resize(id, owner, 10, rate("0.36", 2));
    const rows = await purchases(id);
    expect(rows).toHaveLength(2);
    near(rows[0].end_ago, 0);
    expect(rows[0].cost).toBeCloseTo(1.44, 2);
    near(rows[1].start_ago, 0);
    expectNoOverlap(rows);
  });

  it("repeated changes (2 h ago, then now): each purchase covers only its own span", async () => {
    const { id, owner } = await volume("account-prepaid");
    await reconcile(id, "account-prepaid");
    await rateChangedAgo(id, rate("0.72"), 2);
    await work(id, "resize_volume");
    await resize(id, owner, 30, rate("1.08"));
    const rows = await purchases(id);
    expect(rows).toHaveLength(3);
    // 2 h at 0.36, then 2 h at 0.72, then 1.08 from now
    expect(rows[0].cost).toBeCloseTo(0.72, 2);
    near(rows[0].end_ago, 2 * 3600);
    expect(rows[1].cost).toBeCloseTo(1.44, 2);
    near(rows[1].start_ago, 2 * 3600);
    near(rows[1].end_ago, 0);
    expect(rows[2]).toMatchObject({ rate: 1.08, cost: null });
    expectNoOverlap(rows);
  });

  it("postpaid across a month boundary, then a resize: every segment once, the new rate from the change", async () => {
    const now = new Date();
    const monthStart = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1),
    );
    // ready 1 h before this month began
    const { id, owner } = await volume(
      "account-postpaid",
      new Date(monthStart.valueOf() - HOUR),
    );
    await reconcile(id, "account-postpaid");
    await resize(id, owner, 20, rate("0.72"));
    const rows = await purchases(id);
    const hoursSinceReady = (now.valueOf() - monthStart.valueOf()) / HOUR + 1;
    // (all at 0.36 up to the change; a segment per calendar month)
    const charged = rows
      .filter((r) => r.rate === 0.36)
      .reduce((sum, r) => sum + r.cost, 0);
    expect(charged).toBeCloseTo(0.36 * hoursSinceReady, 1);
    const last = rows[rows.length - 1];
    expect(last).toMatchObject({ rate: 0.72, cost: null });
    near(last.start_ago, 0);
    expectNoOverlap(rows);
  });

  it("a resize the provider confirmed whose billing failed: its retry reconciles the new rate", async () => {
    const { id, owner } = await volume("account-prepaid");
    await reconcile(id, "account-prepaid");
    // (the provider grew it, then billing failed: the size is recorded, the
    //  purchase is still the old one)
    (
      spend.reconcileDedicatedHostPurchaseSessionForAccount as jest.Mock
    ).mockRejectedValueOnce(new Error("the account's bay is away"));
    (estimateDedicatedHostRate as jest.Mock).mockResolvedValueOnce(
      rate("0.72"),
    );
    await resizeVolume({
      account_id: owner,
      id_or_name: id,
      size_gb: 20,
      idempotency_key: randomUUID(),
    } as any);
    await runQueued(id);
    expect(await getComputeVolumeById(id)).toMatchObject({
      size_gb: 20,
      state: "failed",
    });
    expect(await purchases(id)).toHaveLength(1);
    // (the sweep queues what billing owes)
    await enforceComputeVolumeFunding();
    expect(await runQueued(id)).toEqual(["funding_transition"]);
    const rows = await purchases(id);
    expect(rows).toHaveLength(2);
    expect(rows[0].cost).toBeCloseTo(1.44, 2);
    expect(rows[1]).toMatchObject({ rate: 0.72, cost: null });
    expectNoOverlap(rows);
  });

  it("a stale snapshot write after the rate change keeps the new rate and its start", async () => {
    const { id, owner } = await volume("account-prepaid");
    await reconcile(id, "account-prepaid");
    const stale = (await getComputeVolumeById(id))!;
    (estimateDedicatedHostRate as jest.Mock).mockResolvedValueOnce(
      rate("0.72"),
    );
    await resizeVolume({
      account_id: owner,
      id_or_name: id,
      size_gb: 10,
      idempotency_key: randomUUID(),
    } as any);
    const since = (await getComputeVolumeById(id))!.metadata.billing.rate_since;
    expect(since).toBeTruthy();
    // (another writer's older snapshot of the metadata, written back)
    await updateComputeVolume(id, { metadata: stale.metadata });
    const after = (await getComputeVolumeById(id))!.metadata.billing;
    expect(after.rate_since).toBe(since);
    expect(after.rate.hourly_cost_usd).toBe("0.72");
    await runQueued(id);
    const rows = await purchases(id);
    expect(rows).toHaveLength(2);
    expect(rows[0].cost).toBeCloseTo(1.44, 2);
    expect(rows[1]).toMatchObject({ rate: 0.72 });
    near(rows[1].start_ago, 0);
  });
});

describe("a new volume whose first charge can't be opened", () => {
  // (created an hour ago, not ready yet)
  const created = async (funding_mode: "account-prepaid" | "site-funded") => {
    const v = await volume(funding_mode, new Date(Date.now() - HOUR));
    await getPool().query(
      "UPDATE compute_volumes SET ready_at=NULL,billing_updated_at=NULL,billing_state='pending' WHERE id=$1",
      [v.id],
    );
    return v;
  };
  const down = () => {
    throw new Error("home bay unreachable");
  };

  it("is charged from when that works again, and not for the time before", async () => {
    const { id } = await created("account-prepaid");
    (
      reconcileDedicatedHostPurchaseSessionForAccount as jest.Mock
    ).mockImplementationOnce(down);
    await expect(work(id, "provision_volume")).rejects.toThrow("unreachable");
    expect(await purchases(id)).toHaveLength(0);
    // (ready for 3 hours when the sweep finds it)
    const ready = new Date(Date.now() - 3 * HOUR);
    await getPool().query(
      "UPDATE compute_volumes SET ready_at=$2 WHERE id=$1 AND ready_at IS NOT NULL",
      [id, ready],
    );
    await sweep(id);
    const rows = await purchases(id);
    expect(rows).toHaveLength(1);
    near(rows[0].start_ago, 0);
    expect(rows[0].end_ago).toBeNull();
    expect((await row(id)).billing_state).toBe("storage");
    // (nothing is left to do)
    expect(await sweep(id)).toEqual([]);
  });

  it("begins once: if only the reply was lost, the charge that there is goes on", async () => {
    const { id } = await owing(3);
    const reconcileSession =
      reconcileDedicatedHostPurchaseSessionForAccount as jest.Mock;
    const really = reconcileSession.getMockImplementation()!;
    reconcileSession.mockImplementationOnce(async (opts) => {
      await really(opts);
      return down();
    });
    await expect(reconcile(id, "account-prepaid")).rejects.toThrow(
      "unreachable",
    );
    await getPool().query(
      `UPDATE purchases SET period_start=period_start-interval '1 hour'
        WHERE description->>'host_id'=$1`,
      [id],
    );
    await sweep(id);
    const rows = await purchases(id);
    expect(rows).toHaveLength(1);
    near(rows[0].start_ago, 3600);
    expect((await row(id)).billing_state).toBe("storage");
  });

  it("is never charged, if it is deleted before that works", async () => {
    const { id } = await created("account-prepaid");
    (
      reconcileDedicatedHostPurchaseSessionForAccount as jest.Mock
    ).mockImplementationOnce(down);
    await expect(work(id, "provision_volume")).rejects.toThrow("unreachable");
    await getPool().query(
      "UPDATE compute_volumes SET ready_at=$2,desired_state='deleted' WHERE id=$1",
      [id, new Date(Date.now() - 3 * HOUR)],
    );
    await work(id, "delete_volume");
    expect(await purchases(id)).toHaveLength(0);
    expect((await row(id)).billing_state).toBe("closed");
  });

  // (ready for `hours`, and its first charge couldn't be opened)
  const owing = async (hours: number) => {
    const v = await created("account-prepaid");
    await getPool().query(
      "UPDATE compute_volumes SET ready_at=$2 WHERE id=$1",
      [v.id, new Date(Date.now() - hours * HOUR)],
    );
    return v;
  };

  it("can be switched to another funding, which is charged from then", async () => {
    const { id } = await owing(3);
    await switchTo(id, "account-postpaid");
    const rows = await purchases(id);
    expect(rows.map(({ lane }) => lane)).toEqual(["credit"]);
    near(rows[0].start_ago, 0);
    expect((await row(id)).billing_state).toBe("storage");
  });

  it("can grow, and is charged for its size from when the charge begins", async () => {
    const { id, owner } = await owing(3);
    expect(await resize(id, owner, 20, rate("0.72"))).toContain(
      "resize_volume",
    );
    await sweep(id);
    const rows = await purchases(id);
    expect(rows.at(-1)).toMatchObject({ rate: 0.72, end_ago: null });
    for (const { start_ago } of rows) near(start_ago, 0);
  });

  // (another funding was requested before it was ready, which is allowed)
  const switchingEarly = async () => {
    const { id } = await created("account-prepaid");
    await beginComputeVolumeFundingTransition(id, "account-postpaid");
    await getPool().query(
      "UPDATE compute_volumes SET ready_at=$2 WHERE id=$1",
      [id, new Date(Date.now() - 3 * HOUR)],
    );
    expect((await row(id)).billing_state).toBe("transitioning");
    return id;
  };

  it("is charged from a switch requested before it was ready", async () => {
    const id = await switchingEarly();
    await sweep(id);
    const rows = await purchases(id);
    expect(rows.map(({ lane }) => lane)).toEqual(["credit"]);
    near(rows[0].start_ago, 0);
    expect(rows[0].end_ago).toBeNull();
  });

  it("is never charged, if its deletion comes before such a switch", async () => {
    const id = await switchingEarly();
    await getPool().query(
      "UPDATE compute_volumes SET desired_state='deleted' WHERE id=$1",
      [id],
    );
    await work(id, "delete_volume");
    expect(await purchases(id)).toHaveLength(0);
  });

  it("is never charged, if it is deleted after it got another rate", async () => {
    const { id } = await owing(3);
    await getPool().query(
      `UPDATE compute_volumes SET desired_state='deleted',
         metadata=jsonb_set(metadata,'{billing,rate_since}',to_jsonb($2::text)) WHERE id=$1`,
      [id, new Date(Date.now() - HOUR).toISOString()],
    );
    await work(id, "delete_volume");
    expect(await purchases(id)).toHaveLength(0);
    expect((await row(id)).billing_state).toBe("closed");
  });

  it("admins are told if it fails for an hour", async () => {
    const [short, long] = [await owing(59 / 60), await owing(61 / 60)];
    expect((await row(long.id)).billing_updated_at).toBeNull();
    await enforceComputeVolumeFunding();
    const told = (id: string) =>
      (adminAlert as jest.Mock).mock.calls.filter(([a]: any[]) =>
        `${a?.body}`.includes(id),
      );
    expect(told(short.id)).toEqual([]);
    expect(told(long.id)).toHaveLength(1);
    expect(told(long.id)[0][0].body).toMatch(/first charge/);
  });

  it.each([
    "a switch was begun and dropped",
    "a switch waits, without its time",
    "a switch was asked for just now",
  ])("admins are told of that also if %s", async (what) => {
    const told = (id: string) =>
      (adminAlert as jest.Mock).mock.calls.filter(([a]: any[]) =>
        `${a?.body}`.includes(id),
      );
    for (const [hours, alerts] of [
      [2, 1],
      [0.5, 0],
    ]) {
      const { id } = await owing(hours);
      if (what === "a switch was begun and dropped") {
        (
          spend.closeDedicatedHostPurchaseSessionForAccount as jest.Mock
        ).mockImplementationOnce(down);
        await expect(switchTo(id, "account-postpaid")).rejects.toThrow(
          "unreachable",
        );
      } else {
        await beginComputeVolumeFundingTransition(id, "account-postpaid");
        if (what === "a switch waits, without its time") {
          await getPool().query(
            "UPDATE compute_volumes SET metadata=metadata #- '{billing,pending_since}' WHERE id=$1",
            [id],
          );
        }
      }
      const { billing_state, billing_updated_at, metadata } = await row(id);
      expect([billing_state, billing_updated_at]).toEqual([
        "transitioning",
        null,
      ]);
      expect(metadata.billing.pending_funding_mode ?? null).toBe(
        what === "a switch was begun and dropped" ? null : "account-postpaid",
      );
      await enforceComputeVolumeFunding();
      expect(told(id)).toHaveLength(alerts);
      for (const [{ body }] of told(id)) expect(body).toMatch(/first charge/);
    }
  });

  it("isn't charged before it is ready", async () => {
    const { id } = await created("account-prepaid");
    expect(await sweep(id)).toEqual([]);
    expect(await purchases(id)).toHaveLength(0);
  });
});

describe("a funding switch starts the new funding's purchase at the switch", () => {
  it("site to account: the account purchase starts at the switch, not at ready_at", async () => {
    const { id } = await volume("site-funded");
    await reconcile(id, "site-funded");
    await switchTo(id, "account-prepaid");
    const rows = await purchases(id);
    expect(rows).toHaveLength(1);
    near(rows[0].start_ago, 0);
    // (the site paid up to the switch)
    const { rows: site } = await getPool().query(
      "SELECT SUM(quantity)::float AS seconds FROM compute_site_funded_usage WHERE resource_id=$1",
      [id],
    );
    near(site[0].seconds, 4 * 3600);
  });

  it("account to site to account: no time is charged to the account twice, nor while the site paid", async () => {
    const { id } = await volume("account-prepaid");
    await reconcile(id, "account-prepaid");
    await switchTo(id, "site-funded");
    await switchTo(id, "account-prepaid");
    const rows = await purchases(id);
    expect(rows).toHaveLength(2);
    expect(rows[0].cost).toBeCloseTo(1.44, 2);
    expect(rows[1].cost).toBeNull();
    near(rows[1].start_ago, 0);
    expectNoOverlap(rows);
  });

  it("prepaid to postpaid: the old purchase ends exactly where the new one starts", async () => {
    const { id } = await volume("account-prepaid");
    await reconcile(id, "account-prepaid");
    await switchTo(id, "account-postpaid");
    const rows = await purchases(id);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ lane: "prepaid" });
    expect(rows[0].cost).toBeCloseTo(1.44, 2);
    expect(rows[1]).toMatchObject({ lane: "credit", cost: null });
    // (one switch time: no gap, no overlap)
    expect(rows[1].start_ago).toBeCloseTo(rows[0].end_ago, 3);
  });

  // (the new funding's purchase can't be opened yet: no pricing snapshot)
  const breakSnapshot = (id: string) =>
    getPool().query(
      "UPDATE compute_volumes SET metadata=metadata #- '{billing,rate,pricing_snapshot}' WHERE id=$1",
      [id],
    );
  const restoreSnapshot = (id: string) =>
    getPool().query(
      "UPDATE compute_volumes SET metadata=jsonb_set(metadata,'{billing,rate,pricing_snapshot}',$2::jsonb) WHERE id=$1",
      [id, JSON.stringify(snapshot(1))],
    );

  it("a switch whose purchase fails to open, retried later: it starts at the original switch time", async () => {
    const { id } = await volume("site-funded");
    await reconcile(id, "site-funded");
    await breakSnapshot(id);
    await expect(switchTo(id, "account-prepaid")).rejects.toThrow(
      "no pricing snapshot",
    );
    const switchedAt = Date.parse(
      (await getComputeVolumeById(id))!.metadata.billing.funding_since,
    );
    expect(Number.isFinite(switchedAt)).toBe(true);
    // (an hour later in effect: the switch is moved back an hour, then the
    //  snapshot is back and the same work is retried)
    const earlier = new Date(switchedAt - HOUR).toISOString();
    await getPool().query(
      `UPDATE compute_volumes SET metadata=jsonb_set(metadata,'{billing,funding_since}',to_jsonb($2::text)) WHERE id=$1`,
      [id, earlier],
    );
    await restoreSnapshot(id);
    await switchTo(id, "account-prepaid");
    const rows = await purchases(id);
    expect(rows).toHaveLength(1);
    // (from the switch, an hour ago: not from ready_at, 4 h ago, nor now)
    near(rows[0].start_ago, 3600);
  });

  it("a stale snapshot write between the switch and its retry keeps the switch time", async () => {
    const { id } = await volume("account-prepaid");
    await reconcile(id, "account-prepaid");
    const stale = (await getComputeVolumeById(id))!;
    await breakSnapshot(id);
    await expect(switchTo(id, "account-postpaid")).rejects.toThrow(
      "no pricing snapshot",
    );
    const since = (await getComputeVolumeById(id))!.metadata.billing
      .funding_since;
    expect(since).toBeTruthy();
    // (an older snapshot written back, e.g. by a sweep that read it before)
    await updateComputeVolume(id, { metadata: stale.metadata });
    expect(
      (await getComputeVolumeById(id))!.metadata.billing.funding_since,
    ).toBe(since);
    await restoreSnapshot(id);
    await switchTo(id, "account-postpaid");
    const rows = await purchases(id);
    expect(rows).toHaveLength(2);
    expect(rows[0].cost).toBeCloseTo(1.44, 2);
    near(rows[1].start_ago, 0);
    expectNoOverlap(rows);
  });

  it("a purchase refused for a volume that should be billed: never recorded as billed, tried again in a minute, and an admin is told after an hour", async () => {
    const { id } = await volume("account-prepaid");
    await reconcile(id, "account-prepaid");
    await breakSnapshot(id);
    await expect(switchTo(id, "account-postpaid")).rejects.toThrow(
      "no pricing snapshot",
    );
    // (the switch time lost by some other means: the terms are the old ones)
    await getPool().query(
      "UPDATE compute_volumes SET metadata=metadata #- '{billing,funding_since}' WHERE id=$1",
      [id],
    );
    await restoreSnapshot(id);
    const err = await reconcile(id, "account-postpaid").catch((err) => err);
    expect(err).toBeInstanceOf(RetryableComputeWorkError);
    near((err.retryAt.valueOf() - Date.now()) / 1000, 60, 5);
    const owed = await row(id);
    expect(owed).toMatchObject({
      state: "ready",
      billing_state: "transitioning",
    });
    expect((await purchases(id)).map((r) => r.cost)).toEqual([1.44]);
    await pass(id, 2);
    await enforceComputeVolumeFunding();
    expect(alerts(id, "billing change isn't applied")).toHaveLength(1);
  });
});

describe("an accepted rate is always applied, and stored terms survive", () => {
  // (a real quote's shape: its configuration carries explicit nulls)
  const quote = (hourly: string) => ({
    hourly_cost_usd: hourly,
    pricing_snapshot: {
      version: 1,
      components: [],
      configuration: {
        shared_disk_gb: null,
        shared_disk_type: null,
        storage_mode: null,
      },
    },
  });

  it("a quote with nested nulls, a stale snapshot write, then the identical request: nothing is lost or billed twice", async () => {
    const { id, owner } = await volume("account-prepaid");
    await reconcile(id, "account-prepaid");
    await resize(id, owner, 20, quote("0.72"));
    const stale = (await getComputeVolumeById(id))!;
    await updateComputeVolume(id, { metadata: stale.metadata });
    const stored = (await getComputeVolumeById(id))!.metadata.billing.rate;
    expect(stored.pricing_snapshot.configuration).toEqual({
      shared_disk_gb: null,
      shared_disk_type: null,
      storage_mode: null,
    });
    // (the same size and quote again: nothing to do)
    expect(await resize(id, owner, 20, quote("0.72"))).toEqual([]);
    const rows = await purchases(id);
    expect(rows.map((r) => r.rate)).toEqual([0.36, 0.72]);
  });

  it("a repricing while the same action is already running: its work is queued when that one finishes", async () => {
    const { id, owner } = await volume("account-prepaid");
    await reconcile(id, "account-prepaid");
    // (a resize already in progress: the repricing's enqueue is suppressed)
    const active = randomUUID();
    await getPool().query(
      `INSERT INTO compute_resource_work (id,resource_kind,resource_id,action,idempotency_key,payload,state,attempt,locked_by,locked_at,created_at,updated_at)
       VALUES ($1,'volume',$2,'resize_volume',$3,'{}','in_progress',1,'worker-1',NOW(),NOW(),NOW())`,
      [active, id, `active:${id}`],
    );
    (estimateDedicatedHostRate as jest.Mock).mockResolvedValueOnce(
      rate("0.18"),
    );
    await resizeVolume({
      account_id: owner,
      id_or_name: id,
      size_gb: 10,
      idempotency_key: randomUUID(),
    } as any);
    expect(
      (
        await getPool().query(
          "SELECT 1 FROM compute_resource_work WHERE resource_id=$1 AND state='queued'",
          [id],
        )
      ).rows,
    ).toEqual([]);
    // (the running one finishes; the worker then queues what billing owes)
    await getPool().query(
      "UPDATE compute_resource_work SET state='done' WHERE id=$1",
      [active],
    );
    await enqueueVolumeBillingFollowUps(id);
    expect(await runQueued(id)).toEqual(["funding_transition"]);
    const rows = await purchases(id);
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({ rate: 0.18, cost: null });
    near(rows[1].start_ago, 0, 60);
    // (applied: nothing more to queue)
    await enqueueVolumeBillingFollowUps(id);
    expect(await runQueued(id)).toEqual([]);
  });

  it("a repricing whose enqueue was lost, then the identical request again: the work is queued and applied", async () => {
    const { id, owner } = await volume("account-prepaid");
    await reconcile(id, "account-prepaid");
    const key = randomUUID();
    jest
      .spyOn(computeDb, "enqueueComputeWork")
      .mockRejectedValueOnce(new Error("the enqueue was lost"));
    (estimateDedicatedHostRate as jest.Mock).mockResolvedValueOnce(
      rate("0.18"),
    );
    await expect(
      resizeVolume({
        account_id: owner,
        id_or_name: id,
        size_gb: 10,
        idempotency_key: key,
      } as any),
    ).rejects.toThrow("the enqueue was lost");
    jest.restoreAllMocks();
    (resizeProviderComputeVolume as jest.Mock).mockResolvedValue(undefined);
    expect(await resize(id, owner, 10, rate("0.18"))).toEqual([
      "resize_volume",
    ]);
    const rows = await purchases(id);
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({ rate: 0.18, cost: null });
  });

  it("a funding switch pending, a stale snapshot write, then a switch to another target: refused; the purchase's lane matches the volume", async () => {
    const { id, owner } = await volume("site-funded");
    await reconcile(id, "site-funded");
    const stale = (await getComputeVolumeById(id))!;
    await setVolumeFundingMode({
      account_id: owner,
      id_or_name: id,
      funding_mode: "account-postpaid",
      idempotency_key: randomUUID(),
    } as any);
    // (a reconcile that read the row before writes its snapshot back)
    await updateComputeVolume(id, { metadata: stale.metadata });
    expect(
      (await getComputeVolumeById(id))!.metadata.billing.pending_funding_mode,
    ).toBe("account-postpaid");
    await expect(
      setVolumeFundingMode({
        account_id: owner,
        id_or_name: id,
        funding_mode: "account-prepaid",
        idempotency_key: randomUUID(),
      } as any),
    ).rejects.toThrow(/pending/);
    await runQueued(id);
    const after = (await getComputeVolumeById(id))!;
    expect(after.funding_mode).toBe("account-postpaid");
    const rows = await purchases(id);
    expect(rows).toHaveLength(1);
    expect(rows[0].lane).toBe("credit");
  });
});

const request = (id: string, owner: string, funding_mode: string) =>
  setVolumeFundingMode({
    account_id: owner,
    id_or_name: id,
    funding_mode,
    idempotency_key: randomUUID(),
  } as any);

const OWED =
  "billing for the last change to this volume isn't recorded yet; try again in a minute";

describe("funding switches: one at a time, applied only as requested, never stranded", () => {
  it("a switch that fails terminally before it is recorded: dropped, and another target is admitted and applied", async () => {
    const { id, owner } = await volume("site-funded");
    await reconcile(id, "site-funded");
    await request(id, owner, "account-postpaid");
    (
      spend.closeDedicatedHostPurchaseSessionForAccount as jest.Mock
    ).mockRejectedValueOnce(new Error("the old purchase couldn't be closed"));
    await runQueued(id).catch(() => {});
    let after = (await getComputeVolumeById(id))!;
    expect(after.funding_mode).toBe("site-funded");
    expect(after.metadata.billing.pending_funding_mode ?? null).toBeNull();
    // (another target is accepted once billing is as it was, and applied)
    await expect(request(id, owner, "account-prepaid")).rejects.toThrow(OWED);
    await sweep(id);
    await request(id, owner, "account-prepaid");
    await runQueued(id);
    after = (await getComputeVolumeById(id))!;
    expect(after.funding_mode).toBe("account-prepaid");
    expect((await purchases(id)).map((r) => r.lane)).toEqual(["prepaid"]);
  });

  it.each([
    [
      "retryably",
      () =>
        new RetryableComputeWorkError(
          "the provider is busy",
          new Date(Date.now() + 1000),
        ),
    ],
    ["with a lost lease", () => new ComputeWorkLeaseLostError()],
  ])(
    "a switch that fails %s after the close: still pending, another target refused, then applied; the next is applied after it",
    async (_what, failure) => {
      const { id, owner } = await volume("account-prepaid");
      await reconcile(id, "account-prepaid");
      await request(id, owner, "account-postpaid");
      const real = jest.requireActual("@cocalc/server/project-host/spend");
      (
        spend.closeDedicatedHostPurchaseSessionForAccount as jest.Mock
      ).mockImplementationOnce(async (...args: any[]) => {
        await real.closeDedicatedHostPurchaseSessionForAccount(...args);
        throw failure();
      });
      // (only this attempt: its retry, if any, isn't run yet)
      await runQueued(id, 1).catch(() => {});
      expect(
        (await getComputeVolumeById(id))!.metadata.billing.pending_funding_mode,
      ).toBe("account-postpaid");
      await expect(request(id, owner, "site-funded")).rejects.toThrow();
      await expect(request(id, owner, "account-prepaid")).rejects.toThrow(
        /pending/,
      );
      // (the switch runs again and is applied)
      await getPool().query(
        "DELETE FROM compute_resource_work WHERE resource_id=$1",
        [id],
      );
      await work(id, "funding_transition", {
        funding_mode: "account-postpaid",
      });
      expect((await getComputeVolumeById(id))!.funding_mode).toBe(
        "account-postpaid",
      );
      // (then the next request is admitted and applied)
      await request(id, owner, "account-prepaid");
      await runQueued(id);
      expect((await getComputeVolumeById(id))!.funding_mode).toBe(
        "account-prepaid",
      );
      const rows = await purchases(id);
      expect(rows[rows.length - 1]).toMatchObject({
        lane: "prepaid",
        cost: null,
      });
    },
  );

  it("a request while a switch is running: refused until that switch is billed, then applied", async () => {
    const { id, owner } = await volume("site-funded");
    await reconcile(id, "site-funded");
    await request(id, owner, "account-postpaid");
    // (once the postpaid purchase is opened, the owner asks for prepaid)
    const real = jest.requireActual("@cocalc/server/project-host/spend");
    let refused: any;
    (
      spend.reconcileDedicatedHostPurchaseSessionForAccount as jest.Mock
    ).mockImplementation(async (...args: any[]) => {
      await real.reconcileDedicatedHostPurchaseSessionForAccount(...args);
      refused ??= await request(id, owner, "account-prepaid").catch(
        (err) => err,
      );
    });
    await runQueued(id);
    (
      spend.reconcileDedicatedHostPurchaseSessionForAccount as jest.Mock
    ).mockImplementation((...args: any[]) =>
      real.reconcileDedicatedHostPurchaseSessionForAccount(...args),
    );
    expect(`${refused}`).toContain(OWED);
    await request(id, owner, "account-prepaid");
    await runQueued(id);
    const after = (await getComputeVolumeById(id))!;
    expect(after.funding_mode).toBe("account-prepaid");
    expect(after.metadata.billing.pending_funding_mode ?? null).toBeNull();
    const rows = await purchases(id);
    expect(rows.map((r) => r.lane)).toEqual(["credit", "prepaid"]);
    expect(rows[1].cost).toBeNull();
    expectNoOverlap(rows);
  });

  it.each([
    ["the funding sweep", async () => await enforceComputeVolumeFunding()],
    [
      "the same request again",
      async (id: string, owner: string) =>
        await request(id, owner, "account-postpaid"),
    ],
  ])(
    "a switch whose new purchase failed to open is recovered by %s",
    async (_what, recover) => {
      const { id, owner } = await volume("account-prepaid");
      await reconcile(id, "account-prepaid");
      await request(id, owner, "account-postpaid");
      (
        spend.reconcileDedicatedHostPurchaseSessionForAccount as jest.Mock
      ).mockRejectedValueOnce(new Error("the purchase couldn't be opened"));
      await runQueued(id).catch(() => {});
      let after = (await getComputeVolumeById(id))!;
      expect(after.funding_mode).toBe("account-postpaid");
      expect(after.billing_state).toBe("transitioning");
      expect((await purchases(id)).filter((r) => r.cost == null)).toEqual([]);
      await (recover as any)(id, owner);
      await runQueued(id);
      after = (await getComputeVolumeById(id))!;
      expect(after.billing_state).toBe("storage");
      const open = (await purchases(id)).filter((r) => r.cost == null);
      expect(open).toMatchObject([{ lane: "credit" }]);
    },
  );

  // (the volume deleted: requested, then its delete work run first)
  const deleteNow = async (id: string) => {
    await getPool().query(
      `UPDATE compute_volumes SET desired_state='deleted',
         metadata=jsonb_set(metadata,'{delete_requested_by}','"human"') WHERE id=$1`,
      [id],
    );
    await work(id, "delete_volume");
    expect((await getComputeVolumeById(id))!.deleted_at).toBeTruthy();
  };
  const openPurchases = async (id: string) =>
    (await purchases(id)).filter((r) => r.cost == null);

  it("a recovery transition queued, then the volume deleted before it runs: no purchase reopened", async () => {
    const { id, owner } = await volume("account-prepaid");
    await reconcile(id, "account-prepaid");
    await request(id, owner, "account-postpaid");
    (
      spend.reconcileDedicatedHostPurchaseSessionForAccount as jest.Mock
    ).mockRejectedValueOnce(new Error("the purchase couldn't be opened"));
    await runQueued(id, 1).catch(() => {});
    // (its recovery is queued, then the delete runs first)
    await enqueueVolumeBillingFollowUps(id);
    await deleteNow(id);
    const before = (await purchases(id)).length;
    await runQueued(id);
    expect(await openPurchases(id)).toEqual([]);
    // (none even opened and closed again)
    expect(await purchases(id)).toHaveLength(before);
  });

  it("a switch requested, then the volume deleted before its work runs: no purchase opened", async () => {
    const { id, owner } = await volume("account-prepaid");
    await reconcile(id, "account-prepaid");
    await request(id, owner, "account-postpaid");
    await deleteNow(id);
    const before = (await purchases(id)).length;
    await runQueued(id);
    expect(await openPurchases(id)).toEqual([]);
    expect(await purchases(id)).toHaveLength(before);
    expect((await getComputeVolumeById(id))!.funding_mode).toBe(
      "account-prepaid",
    );
  });

  it("a switch whose close fails retryably, the volume deleted while the retry waits, then the retry: no purchase opened", async () => {
    const { id, owner } = await volume("account-prepaid");
    await reconcile(id, "account-prepaid");
    await request(id, owner, "account-postpaid");
    (
      spend.closeDedicatedHostPurchaseSessionForAccount as jest.Mock
    ).mockRejectedValueOnce(
      new RetryableComputeWorkError(
        "the account bay is busy",
        new Date(Date.now() + 60_000),
      ),
    );
    await runQueued(id, 1).catch(() => {});
    await deleteNow(id);
    const before = (await purchases(id)).length;
    const deleted = (await getComputeVolumeById(id))!;
    // (the delayed retry comes due)
    await runQueued(id);
    expect(await openPurchases(id)).toEqual([]);
    expect(await purchases(id)).toHaveLength(before);
    // (left to its deletion: its billing isn't touched again)
    const after = (await getComputeVolumeById(id))!;
    expect(after.billing_state).toBe(deleted.billing_state);
    expect(new Date(after.billing_updated_at!).valueOf()).toBe(
      new Date(deleted.billing_updated_at!).valueOf(),
    );
  });

  it("a second request for the same target, resumed after the first was applied: nothing left pending, and another switch succeeds", async () => {
    const { id, owner } = await volume("account-prepaid");
    await reconcile(id, "account-prepaid");
    await request(id, owner, "account-postpaid");
    await runQueued(id);
    expect((await getComputeVolumeById(id))!.funding_mode).toBe(
      "account-postpaid",
    );
    // (the second request passed the API's checks before the first was
    //  applied, and marks its target only now)
    await beginComputeVolumeFundingTransition(id, "account-postpaid");
    const resumed = (await getComputeVolumeById(id))!;
    expect(resumed.metadata.billing.pending_funding_mode ?? null).toBeNull();
    // (and its billing isn't marked as mid-switch)
    expect(resumed.billing_state).toBe("storage");
    await request(id, owner, "account-prepaid");
    await runQueued(id);
    expect((await getComputeVolumeById(id))!.funding_mode).toBe(
      "account-prepaid",
    );
  });

  it("a pending target equal to the funding already billed is healed after billing; a different one is kept", async () => {
    const { id } = await volume("account-prepaid");
    await reconcile(id, "account-prepaid");
    const setPending = (mode: string) =>
      getPool().query(
        "UPDATE compute_volumes SET metadata=jsonb_set(metadata,'{billing,pending_funding_mode}',to_jsonb($2::text)) WHERE id=$1",
        [id, mode],
      );
    await setPending("account-prepaid");
    await reconcile(id, "account-prepaid");
    expect(
      (await getComputeVolumeById(id))!.metadata.billing.pending_funding_mode ??
        null,
    ).toBeNull();
    await setPending("account-postpaid");
    await reconcile(id, "account-prepaid");
    expect(
      (await getComputeVolumeById(id))!.metadata.billing.pending_funding_mode,
    ).toBe("account-postpaid");
  });

  const markDeleting = (id: string) =>
    getPool().query(
      `UPDATE compute_volumes SET desired_state='deleted',
         metadata=jsonb_set(metadata,'{delete_requested_by}','"human"') WHERE id=$1`,
      [id],
    );

  it("a volume marked for deletion while it is being made ready (not a funding switch): no purchase is opened, or even created", async () => {
    const { id } = await volume("account-prepaid");
    await getPool().query(
      "UPDATE compute_volumes SET ready_at=NULL, state='requested' WHERE id=$1",
      [id],
    );
    // (the provider's create returns while the owner deletes the volume)
    (ensureProviderComputeVolume as jest.Mock).mockImplementationOnce(
      async () => {
        await markDeleting(id);
        return { size_gb: 10, users: [] };
      },
    );
    await getPool().query(
      `INSERT INTO compute_resource_work (id,resource_kind,resource_id,action,idempotency_key,payload,state,attempt,created_at,updated_at)
       VALUES ($1,'volume',$2,'provision_volume',$3,'{}','queued',0,NOW(),NOW())`,
      [randomUUID(), id, `provision:${id}`],
    );
    await runQueued(id, 1).catch(() => {});
    // (the provision itself completed: only billing was held back)
    const { rows: done } = await getPool().query(
      "SELECT state FROM compute_resource_work WHERE resource_id=$1 AND action='provision_volume'",
      [id],
    );
    expect(done.map((r) => r.state)).toEqual(["done"]);
    expect(await purchases(id)).toEqual([]);
  });

  it("a volume marked for deletion while its purchase is being opened: billed until it is deleted", async () => {
    const { id } = await volume("account-prepaid", new Date());
    await pass(id, 4);
    const real = jest.requireActual("@cocalc/server/project-host/spend");
    (
      spend.reconcileDedicatedHostPurchaseSessionForAccount as jest.Mock
    ).mockImplementationOnce(async (...args: any[]) => {
      await real.reconcileDedicatedHostPurchaseSessionForAccount(...args);
      await markDeleting(id);
    });
    await reconcile(id, "account-prepaid");
    await pass(id, 2);
    await work(id, "delete_volume");
    expect((await purchases(id)).map((r) => r.cost)).toEqual([2.16]);
  });

  it("a deletion completed while a purchase's open was paused inside spend: no reversed purchase", async () => {
    const { id } = await volume("account-prepaid");
    await reconcile(id, "account-prepaid");
    // (a new rate, so the next reconcile opens a new purchase)
    await reprice(id, rate("0.72"));
    const real = jest.requireActual("@cocalc/server/project-host/spend");
    (
      spend.reconcileDedicatedHostPurchaseSessionForAccount as jest.Mock
    ).mockImplementationOnce(async (...args: any[]) => {
      // (paused here, the volume is deleted completely: its billing closed)
      await markDeleting(id);
      await work(id, "delete_volume");
      expect((await getComputeVolumeById(id))!.deleted_at).toBeTruthy();
      await real.reconcileDedicatedHostPurchaseSessionForAccount(...args);
    });
    await work(id, "resize_volume");
    const rows = await purchases(id);
    expect(rows[0].cost).toBeCloseTo(1.44, 2);
    for (const r of rows) {
      expect(r.end_ago).not.toBeNull();
      // (no period ends before it starts)
      expect(r.end_ago).toBeLessThanOrEqual(r.start_ago);
    }
    // (the new rate's, by the deletion, for no time; the late one is refused)
    expect(rows.slice(1).map((r) => r.cost)).toEqual([0]);
  });

  it("a deleted volume's billing closed late (its delete work retried a minute later): charged through the deletion only", async () => {
    // (ready 4 h 48 s before its deletion, a minute ago: 1.4448 at 0.36/h
    //  rounds to 1.44; through now it would be 1.45)
    const deletedAt = new Date(Date.now() - 60_000);
    const { id } = await volume(
      "account-prepaid",
      new Date(deletedAt.valueOf() - (4 * 3600 + 48) * 1000),
    );
    await reconcile(id, "account-prepaid");
    await getPool().query(
      `UPDATE compute_volumes SET state='deleted', desired_state='deleted', deleted_at=$2,
         metadata=jsonb_set(metadata,'{delete_requested_by}','"human"') WHERE id=$1`,
      [id, deletedAt],
    );
    await work(id, "delete_volume");
    const rows = await purchases(id);
    expect(rows).toHaveLength(1);
    expect(rows[0].cost).toBeCloseTo(1.44, 2);
    near(rows[0].end_ago, 60, 2);
  });

  it("a volume's deletion whose close runs late (its event slow to record): the purchase ends at the deletion time", async () => {
    const { id } = await volume("account-prepaid");
    await reconcile(id, "account-prepaid");
    const real = volumeDb.appendComputeVolumeEvent;
    jest
      .spyOn(volumeDb, "appendComputeVolumeEvent")
      .mockImplementation(async (opts: any) => {
        const r = await (real as any)(opts);
        if (opts?.action === "delete")
          await new Promise((ok) => setTimeout(ok, 2000));
        return r;
      });
    await deleteNow(id);
    jest.restoreAllMocks();
    const { rows } = await getPool().query(
      `SELECT EXTRACT(EPOCH FROM (p.period_end - v.deleted_at::timestamp))::float AS after_deletion
         FROM purchases p, compute_volumes v
        WHERE v.id=$1::uuid AND p.service='dedicated-host' AND p.description->>'host_id'=$1::text`,
      [id],
    );
    expect(rows).toHaveLength(1);
    expect(Math.abs(rows[0].after_deletion)).toBeLessThan(0.05);
  });

  it("a volume deleted an hour ago, found while its purchase was being opened: closed at its deletion, not now", async () => {
    const { id } = await volume("account-prepaid");
    const real = jest.requireActual("@cocalc/server/project-host/spend");
    (
      spend.reconcileDedicatedHostPurchaseSessionForAccount as jest.Mock
    ).mockImplementationOnce(async (...args: any[]) => {
      await real.reconcileDedicatedHostPurchaseSessionForAccount(...args);
      await getPool().query(
        "UPDATE compute_volumes SET desired_state='deleted', deleted_at=NOW() - interval '1 hour' WHERE id=$1",
        [id],
      );
    });
    await reconcile(id, "account-prepaid");
    const rows = await purchases(id);
    expect(rows).toHaveLength(1);
    // (ready 4 h ago, deleted 1 h ago: 3 h at 0.36/h)
    expect(rows[0].cost).toBeCloseTo(1.08, 2);
    near(rows[0].end_ago, 3600);
  });

  it("transition work for a target nobody requested (stale or superseded): skipped, nothing closed", async () => {
    const { id } = await volume("account-prepaid");
    await reconcile(id, "account-prepaid");
    await work(id, "funding_transition", { funding_mode: "account-postpaid" });
    expect((await getComputeVolumeById(id))!.funding_mode).toBe(
      "account-prepaid",
    );
    const rows = await purchases(id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ lane: "prepaid", cost: null });
  });

  it("the funding sweep queues a ready volume's unapplied rate; never a volume being deleted", async () => {
    const live = await volume("account-prepaid");
    const deleting = await volume("account-prepaid");
    for (const v of [live, deleting]) {
      await reconcile(v.id, "account-prepaid");
      await reprice(v.id, rate("0.18"));
    }
    await getPool().query(
      "UPDATE compute_volumes SET desired_state='deleted' WHERE id=$1",
      [deleting.id],
    );
    await enforceComputeVolumeFunding();
    const queued = async (id: string) =>
      (
        await getPool().query(
          "SELECT action FROM compute_resource_work WHERE resource_id=$1 AND state='queued'",
          [id],
        )
      ).rows.map((r) => r.action);
    expect(await queued(live.id)).toEqual(["funding_transition"]);
    expect(await queued(deleting.id)).toEqual([]);
  });
});

describe("the funding sweep's alert for a billing change not yet applied", () => {
  const alerted = (id: string) =>
    (adminAlert as jest.Mock).mock.calls.some(
      ([a]: any[]) =>
        `${a?.subject}`.includes("billing change") && `${a?.body}`.includes(id),
    );
  const setBilling = (id: string, patch: string) =>
    getPool().query(`UPDATE compute_volumes SET ${patch} WHERE id=$1`, [id]);

  it("a request just made on a volume last billed hours ago: no alert", async () => {
    const { id, owner } = await volume("account-prepaid");
    await reconcile(id, "account-prepaid");
    await setBilling(id, "billing_updated_at=NOW() - interval '4 hours'");
    await request(id, owner, "account-postpaid");
    (adminAlert as jest.Mock).mockClear();
    await enforceComputeVolumeFunding();
    expect(alerted(id)).toBe(false);
  });

  it("a request pending for two hours, its billing updated just now: alerted (measured from the request)", async () => {
    const { id, owner } = await volume("account-prepaid");
    await reconcile(id, "account-prepaid");
    await request(id, owner, "account-postpaid");
    await setBilling(
      id,
      `billing_updated_at=NOW(), metadata=jsonb_set(metadata,'{billing,pending_since}',to_jsonb((NOW() - interval '2 hours')::timestamptz))`,
    );
    (adminAlert as jest.Mock).mockClear();
    await enforceComputeVolumeFunding();
    expect(alerted(id)).toBe(true);
  });

  it("an old request with no stamp (marked before there was one): alerted from its billing's last update", async () => {
    const { id, owner } = await volume("account-prepaid");
    await reconcile(id, "account-prepaid");
    await request(id, owner, "account-postpaid");
    await setBilling(
      id,
      `billing_updated_at=NOW() - interval '2 hours', metadata=metadata #- '{billing,pending_since}'`,
    );
    (adminAlert as jest.Mock).mockClear();
    await enforceComputeVolumeFunding();
    expect(alerted(id)).toBe(true);
  });
});

it("the alert: billing left closed while another request waits is measured by the older of the two ages", async () => {
  const { id, owner } = await volume("account-prepaid");
  await reconcile(id, "account-prepaid");
  await request(id, owner, "account-postpaid");
  await getPool().query(
    `UPDATE compute_volumes SET billing_state='closed', billing_updated_at=NOW() - interval '2 hours',
       metadata=jsonb_set(metadata,'{billing,pending_since}',to_jsonb(NOW()::timestamptz)) WHERE id=$1`,
    [id],
  );
  (adminAlert as jest.Mock).mockClear();
  await enforceComputeVolumeFunding();
  expect(
    (adminAlert as jest.Mock).mock.calls.some(
      ([a]: any[]) =>
        `${a?.subject}`.includes("billing change") && `${a?.body}`.includes(id),
    ),
  ).toBe(true);
});

/** `hours` pass for the volume: every time recorded for it moves back, also in
 * the calls made to its account's bay, so they can arrive again later. */
async function pass(id: string, hours: number) {
  const ago = "make_interval(hours => $2)";
  for (const opts of billingCalls(id).map(({ opts }) => opts)) {
    for (const key of ["started_at", "ended_at", "terms_version"])
      if (opts[key] != null)
        opts[key] = new Date(new Date(opts[key]).valueOf() - hours * HOUR);
  }
  await getPool().query(
    `UPDATE purchases SET description=description || jsonb_build_object('terms_version',(description->>'terms_version')::timestamptz-${ago})
      WHERE description->>'host_id'=$1 AND description ? 'terms_version'`,
    [id, hours],
  );
  await getPool().query(
    `UPDATE resource_billing_ends SET terms_version=terms_version-${ago} WHERE resource_id=$1`,
    [id, hours],
  );
  await getPool().query(
    `UPDATE purchases SET time=time-${ago}, period_start=period_start-${ago}, period_end=period_end-${ago}
      WHERE description->>'host_id'=$1`,
    [id, hours],
  );
  await getPool().query(
    `UPDATE compute_volumes SET created_at=created_at-${ago}, ready_at=ready_at-${ago}, resized_at=resized_at-${ago}, deleted_at=deleted_at-${ago},
       billing_updated_at=billing_updated_at-${ago} WHERE id=$1`,
    [id, hours],
  );
  // (rate_applied_since equals rate_since when applied: both move alike)
  const billing = (await getComputeVolumeById(id))!.metadata.billing;
  const moved: Record<string, any> = Object.fromEntries(
    [
      "rate_since",
      "rate_applied_since",
      "funding_since",
      "pending_since",
      "switch_at",
    ]
      .filter((key) => billing[key])
      .map((key) => [
        key,
        new Date(Date.parse(billing[key]) - hours * HOUR).toISOString(),
      ]),
  );
  if (billing.requested?.retry_at) {
    moved.requested = {
      ...billing.requested,
      retry_at: new Date(
        Date.parse(billing.requested.retry_at) - hours * HOUR,
      ).toISOString(),
    };
  }
  if (billing.past_rates) {
    moved.past_rates = billing.past_rates.map(({ rate, until }) => ({
      rate,
      until: new Date(Date.parse(until) - hours * HOUR).toISOString(),
    }));
  }
  await getPool().query(
    `UPDATE compute_volumes SET metadata=jsonb_set(metadata,'{billing}',(metadata->'billing')||$2::jsonb) WHERE id=$1`,
    [id, JSON.stringify(moved)],
  );
}

/** The calls made so far to open and close the volume's purchases, in order. */
function billingCalls(id: string) {
  const calls: { open: boolean; opts: any; order: number }[] = [];
  for (const open of [true, false]) {
    const { mock } = (
      open
        ? spend.reconcileDedicatedHostPurchaseSessionForAccount
        : spend.closeDedicatedHostPurchaseSessionForAccount
    ) as jest.Mock;
    mock.calls.forEach(([opts], n) => {
      if (opts.host_id === id)
        calls.push({ open, opts, order: mock.invocationCallOrder[n] });
    });
  }
  return calls.sort((a, b) => a.order - b.order);
}

/** Every one of those calls arrives again, late: nothing changes. */
async function expectLateCallsIgnored(id: string) {
  const real = jest.requireActual("@cocalc/server/project-host/spend");
  const before = await purchases(id);
  for (const { open, opts } of billingCalls(id)) {
    expect(opts.terms_version).toBeTruthy();
    if (open) await real.reconcileDedicatedHostPurchaseSessionForAccount(opts);
    else await real.closeDedicatedHostPurchaseSessionForAccount(opts);
  }
  expect((await purchases(id)).map(({ cost, lane }) => [lane, cost])).toEqual(
    before.map(({ cost, lane }) => [lane, cost]),
  );
}

/** The volume's purchases: from ready_at (or a switch) to now, each starting
 * exactly where the last ended: no overlap, no gap, no negative period. */
async function expectContiguous(id: string, readyHoursAgo: number) {
  const rows = await purchases(id);
  near(rows[0].start_ago, readyHoursAgo * 3600);
  for (let i = 1; i < rows.length; i++) {
    expect(rows[i].start_ago).toBeCloseTo(rows[i - 1].end_ago, 3);
    expect(rows[i - 1].start_ago).toBeGreaterThanOrEqual(rows[i - 1].end_ago);
  }
  expect(rows[rows.length - 1].end_ago).toBeNull();
  return rows;
}

describe("a volume's whole history, each hour charged once", () => {
  it("ready for three weeks, then grown: the weeks stay at the old rate; the same request again changes nothing", async () => {
    const { id, owner } = await volume(
      "account-prepaid",
      new Date(Date.now() - 21 * 24 * HOUR),
    );
    await reconcile(id, "account-prepaid");
    await resize(id, owner, 20, rate("0.72"));
    let rows = await expectContiguous(id, 21 * 24);
    // (504 h at 0.36; billed from ready_at at the new rate it was 362.88)
    expect(rows.map((r) => r.cost)).toEqual([181.44, null]);
    await pass(id, 10);
    expect(await resize(id, owner, 20, rate("0.72"))).toEqual([]);
    await work(id, "resize_volume");
    rows = await expectContiguous(id, 21 * 24 + 10);
    expect(rows.map((r) => r.cost)).toEqual([181.44, null]);
    near(rows[1].start_ago, 10 * 3600);
  });

  it("grown twice in a day: 6 h, 12 h and 6 h, each at its own rate", async () => {
    const { id, owner } = await volume("account-prepaid", new Date());
    await reconcile(id, "account-prepaid");
    await pass(id, 6);
    await resize(id, owner, 20, rate("0.72"));
    await pass(id, 12);
    await resize(id, owner, 30, rate("1.08"));
    await pass(id, 6);
    let rows = await expectContiguous(id, 24);
    expect(rows.map((r) => [r.rate, r.cost])).toEqual([
      [0.36, 2.16],
      [0.72, 8.64],
      [1.08, null],
    ]);
    await getPool().query(
      "UPDATE compute_volumes SET desired_state='deleted' WHERE id=$1",
      [id],
    );
    await work(id, "delete_volume");
    rows = await purchases(id);
    expect(rows.map((r) => r.cost)).toEqual([2.16, 8.64, 6.48]);
  });

  it("growth the provider only confirms two days later: the larger size is charged from then, not from the request", async () => {
    const { id, owner } = await volume("account-prepaid", new Date());
    await reconcile(id, "account-prepaid");
    await pass(id, 4);
    (resizeProviderComputeVolume as jest.Mock).mockRejectedValueOnce(
      new Error("quota"),
    );
    await resize(id, owner, 20, rate("0.72"));
    expect(await purchases(id)).toHaveLength(1);
    await pass(id, 48);
    await work(id, "resize_volume");
    const rows = await expectContiguous(id, 52);
    expect(rows.map((r) => r.cost)).toEqual([18.72, null]);
    near(rows[1].start_ago, 0);
  });
});

it("growth done at the provider whose own work failed, found later: charged from when it is found", async () => {
  const { id, owner } = await volume("account-prepaid", new Date());
  await reconcile(id, "account-prepaid");
  await pass(id, 4);
  (resizeProviderComputeVolume as jest.Mock).mockRejectedValueOnce(
    new Error("timeout"),
  );
  await resize(id, owner, 20, rate("0.72"));
  await pass(id, 48);
  (inspectProviderComputeVolume as jest.Mock).mockResolvedValue({
    size_gb: 20,
    users: [],
  });
  await work(id, "reconcile_volume");
  await enqueueVolumeBillingFollowUps(id);
  expect(await runQueued(id)).toEqual(["funding_transition"]);
  const rows = await expectContiguous(id, 52);
  expect(rows.map((r) => r.cost)).toEqual([18.72, null]);
});

describe("volumes whose terms were written before their times were kept", () => {
  it("growth requested then, confirmed now: the history stays at the old rate", async () => {
    const { id } = await volume("account-prepaid");
    await reconcile(id, "account-prepaid");
    await getPool().query(
      `UPDATE compute_volumes SET desired_size_gb=20, billing_state='storage',
         metadata=jsonb_set(metadata,'{billing,rate}',$2::jsonb) WHERE id=$1`,
      [id, JSON.stringify(rate("0.72"))],
    );
    await work(id, "resize_volume");
    const rows = await expectContiguous(id, 4);
    expect(rows.map((r) => r.cost)).toEqual([1.44, null]);
  });

  it("a switch from site funding whose purchase never opened: charged from the switch, not for the time the site paid", async () => {
    const { id } = await volume("account-prepaid");
    await getPool().query(
      "UPDATE compute_volumes SET billing_state='transitioning', billing_updated_at=NOW() - interval '1 hour' WHERE id=$1",
      [id],
    );
    await enforceComputeVolumeFunding();
    await runQueued(id);
    const rows = await expectContiguous(id, 1);
    expect(rows).toHaveLength(1);
  });
});

it("the site-funded sweep, holding a row read before a switch: the new purchase stays open, and site usage is recorded once", async () => {
  const { id } = await volume("site-funded");
  const stale = (await getComputeVolumeById(id))!;
  await switchTo(id, "account-prepaid");
  const list = jest
    .spyOn(volumeDb, "listComputeVolumesForInventory")
    .mockResolvedValue([stale]);
  try {
    await enforceComputeVolumeFunding();
  } finally {
    list.mockRestore();
  }
  await runQueued(id);
  const rows = await purchases(id);
  expect(rows).toHaveLength(1);
  expect(rows[0].end_ago).toBeNull();
  const { rows: site } = await getPool().query(
    "SELECT SUM(quantity)::float AS seconds FROM compute_site_funded_usage WHERE resource_id=$1",
    [id],
  );
  near(site[0].seconds, 4 * 3600);
  expect((await getComputeVolumeById(id))!.billing_state).toBe("storage");
});

describe("a site-funded volume's periodic usage", () => {
  const seconds = async (id: string) =>
    (
      await getPool().query(
        "SELECT COALESCE(SUM(quantity),0)::float AS s, COALESCE(SUM(provider_cost_usd),0)::float AS usd FROM compute_site_funded_usage WHERE resource_id=$1",
        [id],
      )
    ).rows[0];

  it("queued by the sweep and recorded by the volume's own work; growth charges the account nothing", async () => {
    const { id, owner } = await volume("site-funded");
    await enforceComputeVolumeFunding();
    expect(await runQueued(id)).toEqual(["record_site_usage"]);
    near((await seconds(id)).s, 4 * 3600);
    expect((await seconds(id)).usd).toBeCloseTo(1.44, 2);
    // (only a site admin may use site funding)
    await getPool().query(
      "UPDATE accounts SET groups='{admin}' WHERE account_id=$1",
      [owner],
    );
    await resize(id, owner, 20, rate("0.72"));
    await pass(id, 1);
    await enforceComputeVolumeFunding();
    await runQueued(id);
    near((await seconds(id)).s, 5 * 3600);
    expect((await seconds(id)).usd).toBeCloseTo(1.44 + 0.72, 2);
    expect(await purchases(id)).toEqual([]);
  });

  it("a failure leaves the disk ready, and the next pass records the same time", async () => {
    const { id } = await volume("site-funded");
    (
      spend.closeDedicatedHostPurchaseSessionForAccount as jest.Mock
    ).mockRejectedValueOnce(new Error("the account's bay is away"));
    await enforceComputeVolumeFunding();
    await runQueued(id);
    expect((await seconds(id)).s).toBe(0);
    expect((await getComputeVolumeById(id))!.state).toBe("ready");
    await enforceComputeVolumeFunding();
    await runQueued(id);
    near((await seconds(id)).s, 4 * 3600);
  });

  it("switched to the account by another worker meanwhile: nothing is recorded for the site", async () => {
    const { id } = await volume("site-funded");
    (
      spend.closeDedicatedHostPurchaseSessionForAccount as jest.Mock
    ).mockImplementationOnce(async () => {
      await getPool().query(
        "UPDATE compute_volumes SET funding_mode='account-prepaid', billing_state='storage' WHERE id=$1",
        [id],
      );
    });
    await work(id, "record_site_usage");
    expect((await seconds(id)).s).toBe(0);
    expect((await getComputeVolumeById(id))!.billing_state).toBe("storage");
  });
});

it("a pass of the sweep without follow-ups queues none", async () => {
  const { id } = await volume("account-prepaid");
  await reconcile(id, "account-prepaid");
  await reprice(id, rate("0.18"));
  await enforceComputeVolumeFunding({ follow_ups: false });
  expect(await runQueued(id)).toEqual([]);
  await enforceComputeVolumeFunding();
  expect(await runQueued(id)).toEqual(["funding_transition"]);
});

/** What the owner asks for through the resize API, its work only queued. */
async function ask(
  id: string,
  owner: string,
  size_gb: number,
  r: Record<string, any>,
  opts: Record<string, any> = {},
) {
  (estimateDedicatedHostRate as jest.Mock).mockResolvedValue(r);
  return await resizeVolume({
    account_id: owner,
    id_or_name: id,
    size_gb,
    idempotency_key: randomUUID(),
    ...opts,
  } as any);
}

const refuseGrowth = (reason = "quota exceeded") =>
  (resizeProviderComputeVolume as jest.Mock).mockRejectedValue(
    new Error(reason),
  );
const allowGrowth = () =>
  (resizeProviderComputeVolume as jest.Mock).mockImplementation(async (v) => {
    disks.set(v.id, v.desired_size_gb);
  });
const row = async (id: string) => (await getComputeVolumeById(id))!;

/** The growth's pause is over. */
const retryNow = (id: string) =>
  getPool().query(
    `UPDATE compute_volumes SET metadata=metadata #- '{billing,requested,retry_at}' WHERE id=$1`,
    [id],
  );

/** A sweep, then its queued work, as a worker would. */
async function sweep(id: string) {
  await enforceComputeVolumeFunding();
  return await runQueued(id);
}

const siteUsage = async (id: string) =>
  (
    await getPool().query(
      `SELECT COALESCE(SUM(quantity),0)::float AS s, COALESCE(SUM(provider_cost_usd),0)::float AS usd
         FROM compute_site_funded_usage WHERE resource_id=$1`,
      [id],
    )
  ).rows[0];

describe("growth is billed as the provider confirmed it, not as it was requested", () => {
  it("20 GB in progress when 30 GB is requested, and 30 GB never succeeds: only 20 GB is ever billed", async () => {
    const { id, owner } = await volume("account-prepaid", new Date());
    await reconcile(id, "account-prepaid");
    await pass(id, 4);
    let second: any;
    (resizeProviderComputeVolume as jest.Mock).mockImplementationOnce(
      async (v) => {
        // (slow: the second request comes in meanwhile)
        second = await ask(id, owner, 30, rate("1.08")).catch((err) => err);
        disks.set(v.id, 20);
        refuseGrowth();
      },
    );
    await ask(id, owner, 20, rate("0.72"));
    await runQueued(id);
    await pass(id, 3);
    await sweep(id);
    let rows = await expectContiguous(id, 7);
    expect(rows.map((r) => [r.rate, r.cost])).toEqual([
      [0.36, 1.44],
      [0.72, null],
    ]);
    expect(`${second}`).toContain("still being grown to 20 GB");
    expect(await row(id)).toMatchObject({ size_gb: 20, desired_size_gb: 20 });

    // (once 20 GB is done, 30 GB may be requested; it keeps failing)
    await ask(id, owner, 30, rate("1.08"));
    await runQueued(id);
    await pass(id, 5);
    await sweep(id);
    rows = await expectContiguous(id, 12);
    expect(rows.map((r) => [r.rate, r.cost])).toEqual([
      [0.36, 1.44],
      [0.72, null],
    ]);
    expect(await row(id)).toMatchObject({ size_gb: 20, desired_size_gb: 30 });

    allowGrowth();
    await retryNow(id);
    await work(id, "reconcile_volume");
    await runQueued(id);
    rows = await expectContiguous(id, 12);
    expect(rows.map((r) => [r.rate, r.cost])).toEqual([
      [0.36, 1.44],
      [0.72, 5.76],
      [1.08, null],
    ]);
  });

  /** A VM with the volume as its home, provisioned: its disk is looked at,
   * then the provider doesn't create the VM (not what is tested here). */
  async function provisionVm(id: string, owner: string) {
    const vmId = randomUUID();
    await getPool().query(
      `INSERT INTO compute_vms (id,owner_account_id,owning_bay_id,name,public_hostname,bootstrap_revision,funding_mode,provider,region,zone,machine_type,desired_pricing_model,effective_pricing_model,instance_generation,state,desired_state,stop_generation,billing_state,home_volume_id,metadata)
       VALUES ($1::uuid,$2,$3,'vm','vm-' || $1::uuid::text || '.example',2,'account-prepaid','gcp','us-central1','us-central1-a','e2-small','on_demand','on_demand',1,'requested','running',0,'pending',$4,'{}')`,
      [vmId, owner, getConfiguredBayId(), id],
    );
    await expect(
      handleComputeWork({
        resource_kind: "vm",
        resource_id: vmId,
        action: "provision",
        payload: {},
      } as any),
    ).rejects.toThrow("no address yet");
  }

  it("a VM provisioned while growth keeps failing: the volume keeps its size and rate, and the retry is billed from then", async () => {
    const { id, owner } = await volume("account-prepaid", new Date());
    await reconcile(id, "account-prepaid");
    await pass(id, 4);
    refuseGrowth();
    await ask(id, owner, 20, rate("0.72"));
    await runQueued(id);
    await provisionVm(id, owner);
    expect(await row(id)).toMatchObject({
      size_gb: 10,
      effective_size_gb: 10,
      desired_size_gb: 20,
      metadata: { billing: { rate: { hourly_cost_usd: "0.36" } } },
    });
    await pass(id, 6);
    await sweep(id);
    expect(await purchases(id)).toHaveLength(1);
    allowGrowth();
    await ask(id, owner, 20, rate("0.72"));
    await runQueued(id);
    expect(resizeProviderComputeVolume).toHaveBeenCalled();
    const rows = await expectContiguous(id, 10);
    expect(rows.map((r) => [r.rate, r.cost])).toEqual([
      [0.36, 3.6],
      [0.72, null],
    ]);
    near(rows[1].start_ago, 0);
  });

  it("a VM provisioned while the disk's size isn't reported: the known size stays", async () => {
    const { id, owner } = await volume("account-prepaid");
    (inspectProviderComputeVolume as jest.Mock).mockResolvedValue({
      size_gb: 0,
      users: [],
    });
    await provisionVm(id, owner);
    expect(await row(id)).toMatchObject({ size_gb: 10, effective_size_gb: 10 });
  });

  it("a size the provider rounds up is confirmed by the rounded size only", async () => {
    const { id } = await volume("account-prepaid");
    await getPool().query(
      `UPDATE compute_volumes SET provider='nebius', size_gb=50, desired_size_gb=100, effective_size_gb=93 WHERE id=$1`,
      [id],
    );
    expect((await volumeDb.confirmComputeVolumeSize(id, 120, {})).grown).toBe(
      false,
    );
    expect((await volumeDb.confirmComputeVolumeSize(id, 186, {})).grown).toBe(
      true,
    );
  });

  it("growth and another funding in one request: both are done, each from its own time", async () => {
    const { id, owner } = await volume("account-prepaid", new Date());
    await reconcile(id, "account-prepaid");
    await pass(id, 4);
    await ask(id, owner, 20, rate("0.72"), {
      funding_mode: "account-postpaid",
    });
    await runQueued(id);
    expect(await row(id)).toMatchObject({
      size_gb: 20,
      funding_mode: "account-postpaid",
    });
    const rows = await expectContiguous(id, 4);
    expect(rows[0]).toMatchObject({ lane: "prepaid", cost: 1.44 });
    expect(rows[rows.length - 1]).toMatchObject({ lane: "credit", rate: 0.72 });
  });

  it("a VM provisioned after the disk grew but its own work failed: the growth is recorded, and billed by the next sweep from then", async () => {
    const { id, owner } = await volume("account-prepaid", new Date());
    await reconcile(id, "account-prepaid");
    await pass(id, 4);
    refuseGrowth("timeout");
    await ask(id, owner, 20, rate("0.72"));
    await runQueued(id);
    disks.set(id, 20);
    await provisionVm(id, owner);
    expect(await row(id)).toMatchObject({ size_gb: 20, desired_size_gb: 20 });
    await pass(id, 1);
    expect(await sweep(id)).toEqual(["funding_transition"]);
    const rows = await expectContiguous(id, 5);
    expect(rows.map((r) => [r.rate, r.cost])).toEqual([
      [0.36, 1.44],
      [0.72, null],
    ]);
    near(rows[1].start_ago, 3600);
  });

  it("growth requested by an earlier version and done at the provider, its work lost: found, and billed from then, once", async () => {
    const { id } = await volume("account-prepaid");
    await reconcile(id, "account-prepaid");
    // (that version stored the new rate at once, without rate_since)
    await getPool().query(
      `UPDATE compute_volumes SET desired_size_gb=20, state='failed', billing_state='storage',
         metadata=jsonb_set(metadata,'{billing,rate}',$2::jsonb) WHERE id=$1`,
      [id, JSON.stringify(rate("0.72"))],
    );
    disks.set(id, 20);
    // (found by the periodic reconcile, whose follow-up is lost too)
    await work(id, "reconcile_volume");
    expect(await sweep(id)).toEqual(["funding_transition"]);
    expect(await sweep(id)).toEqual([]);
    const rows = await expectContiguous(id, 4);
    expect(rows.map((r) => [r.rate, r.cost])).toEqual([
      [0.36, 1.44],
      [0.72, null],
    ]);
    near(rows[1].start_ago, 0);
  });

  it.each([
    ["still smaller", { size_gb: 10, users: [] }],
    ["of unknown size", { size_gb: 0, users: [] }],
    ["of a size that isn't a number", { size_gb: NaN, users: [] }],
    ["not found", undefined],
  ])(
    "the provider accepts the resize, but the disk is then %s: not confirmed, not billed, tried again",
    async (_what, observed) => {
      const { id, owner } = await volume("account-prepaid");
      await reconcile(id, "account-prepaid");
      (inspectProviderComputeVolume as jest.Mock).mockResolvedValue(observed);
      await ask(id, owner, 20, rate("0.72"));
      expect(await runQueued(id, 1)).toEqual(["resize_volume"]);
      expect(await row(id)).toMatchObject({
        size_gb: 10,
        effective_size_gb: 10,
        desired_size_gb: 20,
        state: "resizing",
      });
      expect(await purchases(id)).toHaveLength(1);
      (inspectProviderComputeVolume as jest.Mock).mockResolvedValue({
        size_gb: 20,
        users: [],
      });
      await retryNow(id);
      expect(await sweep(id)).toEqual(["resize_volume"]);
      expect(await row(id)).toMatchObject({ size_gb: 20, state: "ready" });
      expect((await purchases(id)).map((r) => r.rate)).toEqual([0.36, 0.72]);
      // (the retry saw the disk had grown: not resized again)
      expect(resizeProviderComputeVolume).toHaveBeenCalledTimes(1);
    },
  );

  it("a reconcile while the provider still has the old size, its retry refused: no size, rate or purchase changes", async () => {
    const { id, owner } = await volume("account-prepaid");
    await reconcile(id, "account-prepaid");
    refuseGrowth();
    await ask(id, owner, 20, rate("0.72"));
    await runQueued(id);
    const before = await row(id);
    await retryNow(id);
    await expect(work(id, "reconcile_volume")).rejects.toThrow("quota");
    const after = await row(id);
    expect(after.metadata.billing).toEqual({
      ...before.metadata.billing,
      requested: {
        ...before.metadata.billing.requested,
        tries: 2,
        retry_at: expect.anything(),
      },
    });
    expect(after).toMatchObject({ size_gb: 10, desired_size_gb: 20 });
    expect(after.resized_at).toEqual(before.resized_at);
    expect(await purchases(id)).toHaveLength(1);
  });

  it("a funding switch while growth is pending: the new funding is billed for the size there is, then for the growth", async () => {
    const { id, owner } = await volume("account-prepaid", new Date());
    await reconcile(id, "account-prepaid");
    await pass(id, 4);
    refuseGrowth();
    await ask(id, owner, 20, rate("0.72"));
    await runQueued(id);
    await switchTo(id, "account-postpaid");
    await pass(id, 2);
    let rows = await expectContiguous(id, 6);
    expect(rows.map((r) => [r.lane, r.rate, r.cost])).toEqual([
      ["prepaid", 0.36, 1.44],
      ["credit", 0.36, null],
    ]);
    allowGrowth();
    await retryNow(id);
    await work(id, "resize_volume");
    rows = (await purchases(id)).filter((r) => r.lane === "credit");
    expect(rows[rows.length - 1]).toMatchObject({ rate: 0.72, cost: null });
    near(rows[rows.length - 1].start_ago, 0);
    expectNoOverlap(await purchases(id));
  });

  it("a new rate billing still owes: applied without the provider, and growth only after it", async () => {
    const { id, owner } = await volume("account-prepaid", new Date());
    await reconcile(id, "account-prepaid");
    await pass(id, 4);
    (
      spend.reconcileDedicatedHostPurchaseSessionForAccount as jest.Mock
    ).mockRejectedValueOnce(new Error("the account's bay is away"));
    await resize(id, owner, 10, rate("0.18"));
    await expect(ask(id, owner, 20, rate("0.36"))).rejects.toThrow(OWED);
    expect(await sweep(id)).toEqual(["funding_transition"]);
    expect(inspectProviderComputeVolume).not.toHaveBeenCalled();
    const rows = await expectContiguous(id, 4);
    expect(rows.map((r) => r.rate)).toEqual([0.36, 0.18]);
    await ask(id, owner, 20, rate("0.36"));
  });

  it("growth requested while the disk is being created at the first size: ready and billed at that size, then grown", async () => {
    const { id, owner } = await volume("account-prepaid", new Date());
    await getPool().query(
      "UPDATE compute_volumes SET ready_at=NULL, state='requested' WHERE id=$1",
      [id],
    );
    (ensureProviderComputeVolume as jest.Mock).mockImplementationOnce(
      async (v) => {
        await ask(id, owner, 20, rate("0.72"));
        disks.set(v.id, 10);
        return { size_gb: 10, users: [] };
      },
    );
    await work(id, "provision_volume");
    expect(await row(id)).toMatchObject({
      size_gb: 10,
      desired_size_gb: 20,
      state: "ready",
    });
    expect((await purchases(id)).map((r) => r.rate)).toEqual([0.36]);
    await runQueued(id);
    expect((await row(id)).size_gb).toBe(20);
    expect((await purchases(id)).map((r) => r.rate)).toEqual([0.36, 0.72]);
  });

  it("the same request again just as the growth is confirmed: the volume stays ready, and nothing is owed", async () => {
    const { id, owner } = await volume("account-prepaid");
    await reconcile(id, "account-prepaid");
    await resize(id, owner, 20, rate("0.72"));
    const { rate_since } = (await row(id)).metadata.billing;
    // (the request read the row before; its write sees 20 GB)
    const after = await requestComputeVolumeSize(id, {
      size_gb: 20,
      rate: { ...rate("0.72"), provider_hourly_cost_usd: "0.6" },
    });
    expect(after).toMatchObject({
      state: "ready",
      metadata: { billing: { rate_since } },
    });
    expect(after.metadata.billing.requested).toBeUndefined();
    expect(after.metadata.billing.rate.provider_hourly_cost_usd).toBe("0.6");
  });

  it("an older snapshot of the metadata, written back while growth is pending: the request stays", async () => {
    const { id, owner } = await volume("account-prepaid");
    const stale = await row(id);
    await ask(id, owner, 20, rate("0.72"));
    await updateComputeVolume(id, { metadata: stale.metadata });
    expect((await row(id)).metadata.billing).toMatchObject({
      rate: { hourly_cost_usd: "0.36" },
      requested: { size_gb: 20, rate: { hourly_cost_usd: "0.72" } },
    });
  });
});

describe("growth the provider keeps refusing", () => {
  async function refused() {
    const v = await volume("account-prepaid", new Date());
    await reconcile(v.id, "account-prepaid");
    await pass(v.id, 4);
    refuseGrowth();
    await ask(v.id, v.owner, 500, rate("18"));
    await runQueued(v.id);
    expect(await row(v.id)).toMatchObject({
      state: "failed",
      error: expect.stringContaining("quota"),
    });
    return v;
  }

  it("another size is refused with what to do, and nothing changes; not even a funding change in the same request", async () => {
    const { id, owner } = await refused();
    const before = await row(id);
    (estimateDedicatedHostRate as jest.Mock).mockClear();
    await expect(
      ask(id, owner, 20, rate("0.72"), { funding_mode: "account-postpaid" }),
    ).rejects.toThrow(
      "still being grown to 500 GB; request 500 GB again to retry, or its current size, 10 GB, to cancel that first",
    );
    // (before a quote, or asking the owner to confirm it)
    expect(estimateDedicatedHostRate).not.toHaveBeenCalled();
    // (also when only the write sees it: the request read an older row)
    await expect(
      requestComputeVolumeSize(id, {
        size_gb: 20,
        rate: rate("0.72"),
        funding_mode: "account-postpaid",
      }),
    ).rejects.toThrow("still being grown to 500 GB");
    expect(await row(id)).toEqual(before);
  });

  it("the same size again: tried again, and billed at the newest quote once done", async () => {
    const { id, owner } = await refused();
    allowGrowth();
    await ask(id, owner, 500, rate("17"));
    expect(await runQueued(id)).toEqual(["resize_volume"]);
    expect((await purchases(id)).map((r) => [r.rate, r.cost])).toEqual([
      [0.36, 1.44],
      [17, null],
    ]);
  });

  it("the current size: cancels it, billing is as it was, and another size may be requested", async () => {
    const { id, owner } = await refused();
    await ask(id, owner, 10, rate("0.36"));
    await expect(ask(id, owner, 20, rate("0.72"))).rejects.toThrow(
      "is being cancelled",
    );
    expect(await runQueued(id)).toEqual(["resize_volume"]);
    const cancelled = await row(id);
    expect(cancelled).toMatchObject({
      size_gb: 10,
      desired_size_gb: 10,
      state: "ready",
      error: null,
    });
    expect(cancelled.metadata.billing.requested).toBeUndefined();
    expect(await purchases(id)).toHaveLength(1);
    allowGrowth();
    await resize(id, owner, 20, rate("0.72"));
    expect((await purchases(id)).map((r) => [r.rate, r.cost])).toEqual([
      [0.36, 1.44],
      [0.72, null],
    ]);
  });

  it("a provider that rounds disks up (an older 50 GB volume is a 93 GB disk, and only multiples are accepted): cancelled with 93", async () => {
    const { id, owner } = await volume("account-prepaid");
    await getPool().query(
      `UPDATE compute_volumes SET provider='nebius', region='eu-north1', zone=NULL,
           size_gb=50, desired_size_gb=50, effective_size_gb=93 WHERE id=$1`,
      [id],
    );
    disks.set(id, 93);
    await reconcile(id, "account-prepaid");
    refuseGrowth();
    await ask(id, owner, 186, rate("0.72"));
    await runQueued(id);
    await expect(ask(id, owner, 279, rate("1.08"))).rejects.toThrow(
      "its current size, 93 GB, to cancel",
    );
    await ask(id, owner, 93, rate("0.36"));
    await runQueued(id);
    const after = await row(id);
    expect(after).toMatchObject({ size_gb: 50, desired_size_gb: 50 });
    expect(after.metadata.billing.requested).toBeUndefined();
    expect(await purchases(id)).toHaveLength(1);
  });

  it("cancelled, but the provider had grown the disk: it can't shrink, so it is recorded and billed", async () => {
    const { id, owner } = await refused();
    disks.set(id, 500);
    await ask(id, owner, 10, rate("0.36"));
    await runQueued(id);
    expect(await row(id)).toMatchObject({ size_gb: 500, desired_size_gb: 500 });
    expect((await purchases(id)).map((r) => r.rate)).toEqual([0.36, 18]);
  });

  it("cancelled while the size is unknown, or while the resize is still running: kept until it is known", async () => {
    const { id, owner } = await refused();
    (inspectProviderComputeVolume as jest.Mock).mockResolvedValue({
      size_gb: 0,
      users: [],
    });
    await ask(id, owner, 10, rate("0.36"));
    await runQueued(id);
    expect((await row(id)).metadata.billing.requested.size_gb).toBe(500);
    // (cancelled again meanwhile: the running resize read the row before)
    (inspectProviderComputeVolume as jest.Mock).mockImplementation(
      async (v) => ({
        size_gb: disks.get(v.id) ?? 10,
        users: [],
      }),
    );
    await ask(id, owner, 500, rate("18"));
    (resizeProviderComputeVolume as jest.Mock).mockImplementationOnce(
      async () => {
        await ask(id, owner, 10, rate("0.36"));
        disks.set(id, 500);
      },
    );
    await runQueued(id);
    expect(await row(id)).toMatchObject({ size_gb: 500, desired_size_gb: 500 });
    expect((await purchases(id)).map((r) => r.rate)).toEqual([0.36, 18]);
  });

  it("a cancellation whose work was lost: queued again by the sweep", async () => {
    const { id, owner } = await refused();
    await ask(id, owner, 10, rate("0.36"));
    await getPool().query(
      "UPDATE compute_resource_work SET state='failed' WHERE resource_id=$1",
      [id],
    );
    expect(await sweep(id)).toEqual(["resize_volume"]);
    expect((await row(id)).metadata.billing.requested).toBeUndefined();
  });

  it("a periodic reconcile settles a cancellation too; a VM's look at the disk doesn't", async () => {
    const { id, owner } = await refused();
    await ask(id, owner, 10, rate("0.36"));
    await volumeDb.confirmComputeVolumeSize(id, 10, { state: "ready" });
    expect((await row(id)).metadata.billing.requested.size_gb).toBe(500);
    await work(id, "reconcile_volume");
    expect((await row(id)).metadata.billing.requested).toBeUndefined();
  });

  it("requested by an earlier version, then cancelled: the current size is billed at its own rate", async () => {
    const { id, owner } = await volume("account-prepaid");
    await reconcile(id, "account-prepaid");
    await getPool().query(
      `UPDATE compute_volumes SET desired_size_gb=20, state='failed',
         metadata=jsonb_set(metadata,'{billing,rate}',$2::jsonb) WHERE id=$1`,
      [id, JSON.stringify(rate("0.72"))],
    );
    await ask(id, owner, 10, rate("0.36"));
    await runQueued(id);
    const after = await row(id);
    expect(after).toMatchObject({ size_gb: 10, desired_size_gb: 10 });
    expect(after.metadata.billing.rate.hourly_cost_usd).toBe("0.36");
    expect(after.metadata.billing.requested).toBeUndefined();
    // (the open purchase already has that rate: kept)
    expect(await purchases(id)).toHaveLength(1);
  });

  it("requested by an earlier version, cancelled, but the disk had grown: billed at the growth's rate", async () => {
    const { id, owner } = await volume("account-prepaid");
    await reconcile(id, "account-prepaid");
    await getPool().query(
      `UPDATE compute_volumes SET desired_size_gb=20, state='failed',
         metadata=jsonb_set(metadata,'{billing,rate}',$2::jsonb) WHERE id=$1`,
      [id, JSON.stringify(rate("0.72"))],
    );
    disks.set(id, 20);
    await ask(id, owner, 10, rate("0.36"));
    await runQueued(id);
    expect(await row(id)).toMatchObject({ size_gb: 20, desired_size_gb: 20 });
    expect((await purchases(id)).map((r) => r.rate)).toEqual([0.36, 0.72]);
  });

  it("requested again just as its cancellation is settled: the request stays", async () => {
    const { id } = await refused();
    await volumeDb.confirmComputeVolumeSize(
      id,
      10,
      {},
      { settle_cancelled: true },
    );
    expect((await row(id)).metadata.billing.requested.size_gb).toBe(500);
  });

  it("a volume being deleted can't be resized", async () => {
    const { id } = await volume("account-prepaid");
    await getPool().query(
      "UPDATE compute_volumes SET desired_state='deleted' WHERE id=$1",
      [id],
    );
    await expect(
      requestComputeVolumeSize(id, { size_gb: 20, rate: rate("0.72") }),
    ).rejects.toThrow("being deleted");
  });
});

describe("work that lost its lease to a newer attempt", () => {
  /** Runs `action` as worker-1. When it is about to call `paused`, it is
   * suspended: its lease is reclaimed, `meanwhile` runs, and it resumes. */
  async function superseded(
    id: string,
    action: string,
    payload: Record<string, any>,
    paused: "close" | "reconcile",
    meanwhile: () => Promise<void>,
  ) {
    // (made outside this attempt's lease, so not under it)
    const otherWorker = new AsyncResource("another worker");
    const workId = randomUUID();
    await getPool().query(
      `INSERT INTO compute_resource_work (id,resource_kind,resource_id,action,idempotency_key,payload,state,attempt,locked_by,locked_at,created_at,updated_at)
       VALUES ($1::uuid,'volume',$2,$3,$1::uuid::text,$4,'in_progress',1,'worker-1',NOW(),NOW(),NOW())`,
      [workId, id, action, payload],
    );
    const name = `${paused}DedicatedHostPurchaseSessionForAccount` as const;
    const real = jest.requireActual("@cocalc/server/project-host/spend");
    let resumed = false;
    (spend[name] as jest.Mock).mockImplementationOnce(async (...args) => {
      await getPool().query(
        "UPDATE compute_resource_work SET state='queued', locked_by=NULL, attempt=attempt+1 WHERE id=$1",
        [workId],
      );
      await otherWorker.runInAsyncScope(meanwhile);
      resumed = true;
      return await real[name](...args);
    });
    const lease = { id: workId, worker_id: "worker-1", attempt: 1 };
    await runWithComputeWorkLease(lease, () =>
      processComputeWorkWithLease(
        {
          ...lease,
          resource_kind: "volume",
          resource_id: id,
          action,
          idempotency_key: workId,
          payload,
        } as any,
        "worker-1",
      ),
    ).catch(() => {});
    expect(resumed).toBe(true);
  }

  it("the site's periodic usage, resumed after a switch to the account: the account's purchase stays open, and the site's time is recorded once", async () => {
    const { id } = await volume("site-funded");
    await superseded(id, "record_site_usage", {}, "close", async () => {
      await runQueued(id);
      await switchTo(id, "account-prepaid");
      await pass(id, 1);
    });
    const rows = await purchases(id);
    expect(rows).toHaveLength(1);
    expect(rows[0].end_ago).toBeNull();
    near((await siteUsage(id)).s, 4 * 3600);
    expect((await row(id)).billing_state).toBe("storage");
  });

  it("a switch to postpaid, resumed after another attempt did it: the new purchase stays open", async () => {
    const { id } = await volume("account-prepaid", new Date());
    await reconcile(id, "account-prepaid");
    await pass(id, 4);
    await beginComputeVolumeFundingTransition(id, "account-postpaid");
    await superseded(
      id,
      "funding_transition",
      { funding_mode: "account-postpaid" },
      "close",
      async () => void (await runQueued(id)),
    );
    const rows = await expectContiguous(id, 4);
    expect(rows.map((r) => [r.lane, r.cost])).toEqual([
      ["prepaid", 1.44],
      ["credit", null],
    ]);
  });

  it("an account reconcile, resumed after a switch to the site: no purchase is left open, and nothing is charged for it", async () => {
    const { id } = await volume("account-prepaid", new Date());
    await reconcile(id, "account-prepaid");
    await pass(id, 4);
    await superseded(
      id,
      "funding_transition",
      { funding_mode: "account-prepaid" },
      "reconcile",
      async () => {
        await runQueued(id);
        await switchTo(id, "site-funded");
        await pass(id, 2);
      },
    );
    const rows = await purchases(id);
    expect(rows.map((r) => r.end_ago === null)).not.toContain(true);
    expect(rows.reduce((sum, r) => sum + r.cost, 0)).toBeCloseTo(1.44, 2);
  });

  it.each([
    ["by the sweep", async (id: string) => void (await sweep(id))],
    [
      "by a switch back to the account",
      (id: string) => switchTo(id, "account-prepaid"),
    ],
    [
      "by the volume's deletion",
      async (id: string) => {
        await updateComputeVolume(id, { desired_state: "deleted" });
        await work(id, "delete_volume");
      },
    ],
  ])(
    "an account purchase an older worker left open on a site-funded volume, closed %s: it ends at the switch to the site, so it charges nothing",
    async (_what, close) => {
      const { id } = await volume("account-prepaid", new Date());
      await reconcile(id, "account-prepaid");
      const [opened] = (
        spend.reconcileDedicatedHostPurchaseSessionForAccount as jest.Mock
      ).mock.calls[0];
      await pass(id, 4);
      await switchTo(id, "site-funded");
      // (it resumed, opened the purchase, and died; it sent no terms_version)
      await spend.reconcileDedicatedHostPurchaseSessionForAccount({
        ...opened,
        terms_version: undefined,
      });
      await pass(id, 3);
      await close(id);
      const rows = await purchases(id);
      expect(rows.slice(0, 2).map((r) => r.cost)).toEqual([1.44, 0]);
      expect(rows.slice(2).map((r) => r.cost)).toEqual(
        (await row(id)).funding_mode === "site-funded" ? [] : [null],
      );
      near((await siteUsage(id)).s, 3 * 3600);
    },
  );

  it("an account reconcile at the old rate, resumed after growth was billed: the growth's purchase stays", async () => {
    const { id, owner } = await volume("account-prepaid", new Date());
    await reconcile(id, "account-prepaid");
    await pass(id, 4);
    await superseded(
      id,
      "funding_transition",
      { funding_mode: "account-prepaid" },
      "reconcile",
      async () => {
        await runQueued(id);
        await resize(id, owner, 20, rate("0.72"));
      },
    );
    const rows = await expectContiguous(id, 4);
    expect(rows.map((r) => [r.rate, r.cost])).toEqual([
      [0.36, 1.44],
      [0.72, null],
    ]);
  });
});

describe("the site's cost across a change of rate", () => {
  it("recorded late: each rate for its own time", async () => {
    const { id } = await volume("site-funded");
    await reprice(id, rate("0.72"));
    await pass(id, 2);
    // (one change at a time, also for the site's cost)
    await expect(reprice(id, rate("1.08"))).rejects.toThrow(OWED);
    await sweep(id);
    await reprice(id, rate("1.08"));
    await pass(id, 1);
    await sweep(id);
    const usage = await siteUsage(id);
    near(usage.s, 7 * 3600);
    expect(usage.usd).toBeCloseTo(4 * 0.36 + 2 * 0.72 + 1.08, 2);
    expect((await row(id)).metadata.billing.past_rates).toBeUndefined();
    await pass(id, 1);
    await sweep(id);
    expect((await siteUsage(id)).usd).toBeCloseTo(
      4 * 0.36 + 2 * 0.72 + 2.16,
      2,
    );
  });

  it("recorded by the switch to the account: the same, and the account pays the new rate from the switch", async () => {
    const { id } = await volume("site-funded");
    // (requested before the rate, by an earlier version that allowed both)
    await beginComputeVolumeFundingTransition(id, "account-prepaid");
    const { metadata } = await row(id);
    await getPool().query(
      `UPDATE compute_volumes SET metadata=jsonb_set(metadata,'{billing}',$2::jsonb) WHERE id=$1`,
      [
        id,
        JSON.stringify({
          ...metadata.billing,
          rate: rate("0.72"),
          rate_since: new Date().toISOString(),
          past_rates: [{ rate: rate("0.36"), until: new Date().toISOString() }],
        }),
      ],
    );
    await pass(id, 2);
    await work(id, "funding_transition", { funding_mode: "account-prepaid" });
    const usage = await siteUsage(id);
    near(usage.s, 6 * 3600);
    expect(usage.usd).toBeCloseTo(4 * 0.36 + 2 * 0.72, 2);
    const rows = await purchases(id);
    expect(rows.map((r) => r.rate)).toEqual([0.72]);
    near(rows[0].start_ago, 0);
  });
});

/** The account's bay is away: no purchase can be opened or closed. */
const billingDown = () => {
  for (const name of [
    "reconcileDedicatedHostPurchaseSessionForAccount",
    "closeDedicatedHostPurchaseSessionForAccount",
  ] as const)
    (spend[name] as jest.Mock).mockImplementation(async () => {
      throw new Error("the account's bay is away");
    });
};
const billingUp = () => {
  const real = jest.requireActual("@cocalc/server/project-host/spend");
  for (const name of [
    "reconcileDedicatedHostPurchaseSessionForAccount",
    "closeDedicatedHostPurchaseSessionForAccount",
  ] as const)
    (spend[name] as jest.Mock).mockImplementation((...args: any[]) =>
      real[name](...args),
    );
};
const makeAdmin = (owner: string) =>
  getPool().query("UPDATE accounts SET groups='{admin}' WHERE account_id=$1", [
    owner,
  ]);
/** Deleted through the volume's own work, as the API and the worker do. */
async function remove(id: string) {
  await updateComputeVolume(id, { desired_state: "deleted" });
  await computeDb.enqueueComputeWork({
    resource_kind: "volume",
    resource_id: id,
    action: "delete_volume",
    idempotency_key: randomUUID(),
  });
  return await runQueued(id);
}
const charges = async (id: string) =>
  (await purchases(id)).map((r) => [r.rate, r.cost]);
const alerts = (id: string, subject: string) =>
  (adminAlert as jest.Mock).mock.calls.filter(
    ([a]: any[]) => a.subject.includes(subject) && a.body.includes(id),
  );

describe("one change at a time while billing is away", () => {
  afterEach(billingUp);

  /** 4 h at 0.36/h, then 2 h at 0.18/h that billing hasn't recorded. */
  async function repriced() {
    const { id, owner } = await volume("account-prepaid", new Date());
    await makeAdmin(owner);
    await reconcile(id, "account-prepaid");
    await pass(id, 4);
    billingDown();
    await resize(id, owner, 10, rate("0.18"));
    await pass(id, 2);
    await sweep(id);
    return { id, owner };
  }

  it("growth, another price and another funding are refused, and change nothing; then each hour is charged at its own rate", async () => {
    const { id, owner } = await repriced();
    const before = await row(id);
    await expect(ask(id, owner, 20, rate("0.36"))).rejects.toThrow(OWED);
    await expect(ask(id, owner, 10, rate("0.72"))).rejects.toThrow(OWED);
    await expect(
      ask(id, owner, 10, rate("0.18"), { funding_mode: "site-funded" }),
    ).rejects.toThrow(OWED);
    // (exactly this: refused before anything is authorized)
    await expect(request(id, owner, "site-funded")).rejects.toEqual(
      new Error(OWED),
    );
    // (also in the writes themselves: the request read an older row)
    await expect(
      requestComputeVolumeSize(id, { size_gb: 20, rate: rate("0.36") }),
    ).rejects.toThrow(OWED);
    expect(
      await beginComputeVolumeFundingTransition(id, "site-funded"),
    ).toBeUndefined();
    expect(await row(id)).toEqual(before);
    billingUp();
    await sweep(id);
    await resize(id, owner, 20, rate("0.36"));
    const rows = await expectContiguous(id, 6);
    expect(rows.map((r) => [r.rate, r.cost])).toEqual([
      [0.36, 1.44],
      [0.18, 0.36],
      [0.36, null],
    ]);
  });

  it("the same price again is accepted, and its billing is tried again", async () => {
    const { id, owner } = await repriced();
    billingUp();
    await resize(id, owner, 10, rate("0.18"));
    const rows = await expectContiguous(id, 6);
    expect(rows.map((r) => r.cost)).toEqual([1.44, null]);
  });

  it("deleted: the change it owes is charged first, from its own start, to the deletion", async () => {
    const { id } = await repriced();
    billingUp();
    await remove(id);
    expect(await charges(id)).toEqual([
      [0.36, 1.44],
      [0.18, 0.36],
    ]);
    expect((await row(id)).billing_state).toBe("closed");
  });

  it("deleted while billing is still away: the disk is deleted, and the billing is closed at the deletion once it can be", async () => {
    const { id } = await repriced();
    await remove(id);
    expect(deleteProviderComputeVolume).toHaveBeenCalledTimes(1);
    const deleted = await row(id);
    expect(deleted).toMatchObject({ state: "deleted", error: null });
    expect(deleted.deleted_at).toBeTruthy();
    await pass(id, 3);
    await closeDeletedComputeVolumeBilling();
    expect((await row(id)).billing_state).not.toBe("closed");
    expect(alerts(id, "billing isn't closed")).not.toEqual([]);
    billingUp();
    await closeDeletedComputeVolumeBilling();
    expect((await row(id)).billing_state).toBe("closed");
    expect(await charges(id)).toEqual([
      [0.36, 1.44],
      [0.18, 0.36],
    ]);
    // (done: whatever runs again adds nothing)
    await closeDeletedComputeVolumeBilling();
    await work(id, "delete_volume");
    expect(await charges(id)).toHaveLength(2);
  });

  it("a switch from the site whose purchase couldn't be opened, then deleted: charged from the switch to the deletion", async () => {
    const { id, owner } = await volume("site-funded", new Date());
    await makeAdmin(owner);
    await reconcile(id, "site-funded");
    await pass(id, 4);
    (
      spend.reconcileDedicatedHostPurchaseSessionForAccount as jest.Mock
    ).mockRejectedValue(new Error("the account's bay is away"));
    await request(id, owner, "account-prepaid");
    await runQueued(id);
    await pass(id, 2);
    await expect(ask(id, owner, 20, rate("0.72"))).rejects.toThrow(OWED);
    await expect(request(id, owner, "site-funded")).rejects.toThrow(OWED);
    expect(
      await beginComputeVolumeFundingTransition(id, "site-funded"),
    ).toBeUndefined();
    await remove(id);
    await pass(id, 1);
    billingUp();
    await closeDeletedComputeVolumeBilling();
    expect(await charges(id)).toEqual([[0.36, 0.72]]);
    near((await siteUsage(id)).s, 4 * 3600);
  });

  it("growth done while a switch waits: it stays a request until the switch is billed, then is billed from then", async () => {
    const { id, owner } = await volume("account-prepaid", new Date());
    await reconcile(id, "account-prepaid");
    await pass(id, 4);
    await ask(id, owner, 20, rate("0.72"));
    await request(id, owner, "account-postpaid");
    await work(id, "resize_volume");
    expect(await row(id)).toMatchObject({
      size_gb: 10,
      desired_size_gb: 20,
      effective_size_gb: 20,
      state: "resizing",
    });
    // (not logged as done, nor tried again before the switch is billed)
    const { rows: done } = await getPool().query(
      "SELECT 1 FROM compute_resource_events WHERE resource_id=$1 AND action='resize' AND status='success'",
      [id],
    );
    expect(done).toEqual([]);
    await getPool().query(
      "DELETE FROM compute_resource_work WHERE resource_id=$1",
      [id],
    );
    await enqueueVolumeBillingFollowUps(id);
    const { rows: queued } = await getPool().query(
      "SELECT action FROM compute_resource_work WHERE resource_id=$1",
      [id],
    );
    expect(queued).toEqual([{ action: "funding_transition" }]);
    await runQueued(id);
    expect(await row(id)).toMatchObject({ size_gb: 20, state: "ready" });
    expect((await purchases(id)).map((r) => [r.lane, r.rate])).toEqual([
      ["prepaid", 0.36],
      ["credit", 0.36],
      ["credit", 0.72],
    ]);
    // (the disk was enlarged once)
    expect(resizeProviderComputeVolume).toHaveBeenCalledTimes(1);
  });

  it("growth cancelled at a new price while a switch waits: cancelled, and the price stays as it was", async () => {
    const { id, owner } = await volume("account-prepaid", new Date());
    await reconcile(id, "account-prepaid");
    await pass(id, 4);
    refuseGrowth();
    await ask(id, owner, 20, rate("0.72"));
    await request(id, owner, "account-postpaid");
    await ask(id, owner, 10, rate("0.5"), {
      funding_mode: "account-postpaid",
    });
    const cancelled = await row(id);
    expect(cancelled.metadata.billing.rate.hourly_cost_usd).toBe("0.36");
    expect(Number(cancelled.authorized_monthly_cost)).toBeCloseTo(0.36 * 730);
    expect(Number(cancelled.monthly_price_per_gb)).toBeCloseTo(0.036 * 730);
    await runQueued(id);
    expect((await row(id)).metadata.billing.requested).toBeUndefined();
    expect((await purchases(id)).map((r) => [r.lane, r.rate])).toEqual([
      ["prepaid", 0.36],
      ["credit", 0.36],
    ]);
  });

  it("a rate and a switch both owed (requested under an earlier version): the rate is charged until the switch", async () => {
    const { id } = await repriced();
    await getPool().query(
      `UPDATE compute_volumes SET billing_state='transitioning',
         metadata=jsonb_set(metadata,'{billing,pending_funding_mode}','"account-postpaid"') WHERE id=$1`,
      [id],
    );
    billingUp();
    await work(id, "funding_transition", { funding_mode: "account-postpaid" });
    expect(await charges(id)).toEqual([
      [0.36, 1.44],
      [0.18, 0.36],
      [0.18, null],
    ]);
  });

  it("deleted volumes' billing: one that keeps failing doesn't hold up the others; one with work left is that work's", async () => {
    const ids: string[] = [];
    for (let n = 0; n < 3; n += 1) {
      const { id } = await volume("account-prepaid", new Date());
      await reconcile(id, "account-prepaid");
      ids.push(id);
    }
    billingDown();
    for (const id of ids) await remove(id);
    const [bad, busy, good] = ids;
    await computeDb.enqueueComputeWork({
      resource_kind: "volume",
      resource_id: busy,
      action: "delete_volume",
      idempotency_key: randomUUID(),
    });
    billingUp();
    const real = jest.requireActual("@cocalc/server/project-host/spend");
    (
      spend.closeDedicatedHostPurchaseSessionForAccount as jest.Mock
    ).mockImplementation(async (opts: any) => {
      if (opts.host_id === bad) throw new Error("the account's bay is away");
      return await real.closeDedicatedHostPurchaseSessionForAccount(opts);
    });
    await closeDeletedComputeVolumeBilling();
    const state = async (id: string) => (await row(id)).billing_state;
    expect(await state(good)).toBe("closed");
    expect(await state(bad)).not.toBe("closed");
    expect(await state(busy)).not.toBe("closed");
    billingUp();
    await closeDeletedComputeVolumeBilling();
    expect(await state(bad)).toBe("closed");
    await runQueued(busy);
    expect(await state(busy)).toBe("closed");
  });
});

describe("a larger disk that nobody asks for, and growth that doesn't end", () => {
  /** 500 GB requested at 18/h and refused by the provider. */
  async function refused500() {
    const v = await volume("account-prepaid", new Date());
    await reconcile(v.id, "account-prepaid");
    refuseGrowth();
    await ask(v.id, v.owner, 500, rate("18"));
    await runQueued(v.id);
    return v;
  }

  it("cancelled, and done by the provider later: not billed, an admin is told once per size; asked for again, it is billed from then", async () => {
    const { id, owner } = await refused500();
    await ask(id, owner, 10, rate("0.36"));
    await runQueued(id);
    disks.set(id, 500);
    for (let n = 0; n < 3; n += 1) await work(id, "reconcile_volume");
    await pass(id, 2);
    await sweep(id);
    expect(await row(id)).toMatchObject({
      size_gb: 10,
      desired_size_gb: 10,
      effective_size_gb: 500,
      metadata: { billing: { unbilled_size_gb: 500 } },
    });
    expect(await charges(id)).toEqual([[0.36, null]]);
    expect(alerts(id, "larger than what is billed")).toHaveLength(1);
    disks.set(id, 600);
    for (let n = 0; n < 2; n += 1) await work(id, "reconcile_volume");
    expect(alerts(id, "larger than what is billed")).toHaveLength(2);
    await resize(id, owner, 500, rate("18"));
    expect(await charges(id)).toEqual([
      [0.36, 0.72],
      [18, null],
    ]);
    // (still 100 GB more than that, which was told already)
    await work(id, "reconcile_volume");
    expect(alerts(id, "larger than what is billed")).toHaveLength(2);
    expect(await row(id)).toMatchObject({
      size_gb: 500,
      metadata: { billing: { unbilled_size_gb: 600 } },
    });
  });

  it("cancelled after the provider had done it: the monthly cost is again the larger size's", async () => {
    const { id, owner } = await refused500();
    disks.set(id, 500);
    await ask(id, owner, 10, rate("0.36"));
    expect(Number((await row(id)).authorized_monthly_cost)).toBeCloseTo(262.8);
    await runQueued(id);
    const after = await row(id);
    expect(after.size_gb).toBe(500);
    expect(Number(after.authorized_monthly_cost)).toBeCloseTo(18 * 730);
    expect(Number(after.monthly_price_per_gb)).toBeCloseTo((18 * 730) / 500);
  });

  const waits = async (id: string) =>
    Math.round(
      (Date.parse((await row(id)).metadata.billing.requested.retry_at) -
        Date.now()) /
        1000,
    );

  it("refused by the provider: tried after 15 s, then twice as long each time, at most an hour; an admin is told once", async () => {
    const { id, owner } = await refused500();
    const tries = () =>
      (resizeProviderComputeVolume as jest.Mock).mock.calls.length;
    expect(tries()).toBe(1);
    const seen: number[] = [];
    for (let n = 1; n <= 10; n += 1) {
      seen.push(await waits(id));
      // (whatever looks at it meanwhile leaves it, and why it failed)
      await work(id, "reconcile_volume");
      await work(id, "resize_volume");
      expect(await sweep(id)).toEqual([]);
      expect(tries()).toBe(n);
      expect(await row(id)).toMatchObject({
        state: "failed",
        error: expect.stringContaining("quota"),
        // (what the provider has is still recorded)
        metadata: { provider: { size_gb: 10 } },
      });
      await retryNow(id);
      expect(await sweep(id)).toEqual(["resize_volume"]);
    }
    [15, 30, 60, 120, 240, 480, 960, 1920, 3600, 3600].forEach((s, i) =>
      near(seen[i], s, 5),
    );
    expect(alerts(id, "isn't confirmed")).toHaveLength(1);
    // (the owner asks again: tried at once, and counted from the start)
    await ask(id, owner, 500, rate("18"));
    expect(await runQueued(id)).toEqual(["resize_volume"]);
    near(await waits(id), 15, 5);
    allowGrowth();
    await retryNow(id);
    await sweep(id);
    expect(await charges(id)).toHaveLength(2);
  });

  it.each([
    ["is unknown", { size_gb: 0, users: [] }],
    ["can't be found", undefined],
  ])(
    "accepted, but the size %s: paused, not sent again and again; cancelled by the owner, that is tried at the same pace",
    async (_what, observed) => {
      const { id, owner } = await volume("account-prepaid", new Date());
      await reconcile(id, "account-prepaid");
      (inspectProviderComputeVolume as jest.Mock).mockResolvedValue(observed);
      await ask(id, owner, 20, rate("0.72"));
      expect(await runQueued(id)).toEqual(["resize_volume"]);
      expect(await sweep(id)).toEqual([]);
      expect(resizeProviderComputeVolume).toHaveBeenCalledTimes(1);
      await ask(id, owner, 10, rate("0.36"));
      expect(await runQueued(id)).toEqual(["resize_volume"]);
      expect(await sweep(id)).toEqual([]);
      near(await waits(id), 15, 5);
      expect(await charges(id)).toEqual([[0.36, null]]);
      // (known again: settled)
      (inspectProviderComputeVolume as jest.Mock).mockResolvedValue({
        size_gb: 10,
        users: [],
      });
      await retryNow(id);
      await sweep(id);
      expect((await row(id)).metadata.billing.requested).toBeUndefined();
      expect(resizeProviderComputeVolume).toHaveBeenCalledTimes(1);
    },
  );

  it("the provider can't be asked about a cancelled growth: paused too", async () => {
    const { id, owner } = await refused500();
    (inspectProviderComputeVolume as jest.Mock).mockRejectedValue(
      new Error("timeout"),
    );
    await ask(id, owner, 10, rate("0.36"));
    expect(await runQueued(id)).toEqual(["resize_volume"]);
    expect(await sweep(id)).toEqual([]);
    near(await waits(id), 15, 5);
    const asked = () =>
      (inspectProviderComputeVolume as jest.Mock).mock.calls.length;
    const before = asked();
    await work(id, "resize_volume");
    expect(asked()).toBe(before);
  });
});

// (PGlite runs in this process, so its clock is the one that is off)
const postgresIt = process.env.COCALC_TEST_USE_PGLITE ? it.skip : it;

postgresIt(
  "a hub or worker whose clock is off: a change takes effect at the database's time",
  async () => {
    const { id } = await volume("account-prepaid");
    await getPool().query(
      "UPDATE compute_volumes SET created_at=ready_at WHERE id=$1",
      [id],
    );
    await reconcile(id, "account-prepaid");
    const now = Date.now();
    jest.useFakeTimers({
      now: now - 3 * HOUR,
      doNotFake: [
        "hrtime",
        "nextTick",
        "performance",
        "queueMicrotask",
        "setImmediate",
        "clearImmediate",
        "setInterval",
        "clearInterval",
        "setTimeout",
        "clearTimeout",
      ],
    });
    try {
      await reprice(id, rate("0.72"));
    } finally {
      jest.useRealTimers();
    }
    const { rate_since } = (await row(id)).metadata.billing;
    near(Date.parse(rate_since) / 1000, now / 1000);
  },
);

type Funding = "account-prepaid" | "account-postpaid" | "site-funded";
const realSpend = () =>
  jest.requireActual("@cocalc/server/project-host/spend") as typeof spend;
const closeOnce = (fn: (opts: any) => Promise<void>) =>
  (
    spend.closeDedicatedHostPurchaseSessionForAccount as jest.Mock
  ).mockImplementationOnce(fn);
const openOnce = (fn: (opts: any) => Promise<any>) =>
  (
    spend.reconcileDedicatedHostPurchaseSessionForAccount as jest.Mock
  ).mockImplementationOnce(fn);
const replyLost = () =>
  new RetryableComputeWorkError(
    "the account's bay didn't answer",
    new Date(Date.now() + 1000),
  );
const setPending = (id: string, mode: string | null) =>
  getPool().query(
    "UPDATE compute_volumes SET metadata=jsonb_set(metadata,'{billing,pending_funding_mode}',$2::jsonb) WHERE id=$1",
    [id, JSON.stringify(mode)],
  );

/** What each payer pays in all, in USD (the volume deleted, so all is closed). */
async function paid(id: string) {
  const rows = await purchases(id);
  expectNoOverlap(rows);
  const lane = (name: string) =>
    Number(
      rows
        .filter((r) => r.lane === name)
        .reduce((sum, r) => sum + r.cost, 0)
        .toFixed(2),
    );
  expect(rows.filter((r) => r.end_ago == null)).toEqual([]);
  return {
    "account-prepaid": lane("prepaid"),
    "account-postpaid": lane("credit"),
    "site-funded": Number((await siteUsage(id)).usd.toFixed(2)),
  };
}

describe("a funding switch interrupted, 4 h at 0.36/h: every hour is still paid once, by the right payer", () => {
  const interruptions: Record<string, () => void> = {
    "the lease lost right after the close was committed": () =>
      closeOnce(async (opts) => {
        await realSpend().closeDedicatedHostPurchaseSessionForAccount(opts);
        throw new ComputeWorkLeaseLostError();
      }),
    "the reply to a committed close lost": () =>
      closeOnce(async (opts) => {
        await realSpend().closeDedicatedHostPurchaseSessionForAccount(opts);
        throw replyLost();
      }),
    "the close never arrived": () =>
      closeOnce(async () => {
        throw replyLost();
      }),
    "the lease lost before the switch is recorded": () => {
      jest
        .spyOn(volumeDb, "recordComputeVolumeFundingSwitch")
        .mockRejectedValueOnce(new ComputeWorkLeaseLostError());
    },
  };
  const continuations: Record<
    string,
    {
      run: (id: string, to: Funding) => Promise<any>;
      // who pays for the 2 h after the interruption
      payer: (from: Funding, to: Funding) => Funding;
    }
  > = {
    retried: {
      run: (id, to) => work(id, "funding_transition", { funding_mode: to }),
      payer: (_from, to) => to,
    },
    deleted: { run: remove, payer: (from) => from },
    "dropped, as its retry fails for good": {
      run: async (id, to) => {
        closeOnce(async () => {
          throw new Error("refused");
        });
        await expect(
          work(id, "funding_transition", { funding_mode: to }),
        ).rejects.toThrow("refused");
        await sweep(id);
      },
      payer: (from) => from,
    },
    "no longer requested": {
      run: async (id, to) => {
        await setPending(id, null);
        await work(id, "funding_transition", { funding_mode: to });
        await sweep(id);
      },
      payer: (from) => from,
    },
  };
  const switches: [Funding, Funding][] = [
    ["account-prepaid", "account-postpaid"],
    ["account-postpaid", "account-prepaid"],
    ["account-prepaid", "site-funded"],
    ["account-postpaid", "site-funded"],
    ["site-funded", "account-prepaid"],
    ["site-funded", "account-postpaid"],
  ];
  afterEach(() => {
    jest.restoreAllMocks();
    billingUp();
  });

  it.each(
    switches.flatMap(([from, to]) =>
      Object.keys(interruptions).flatMap((interrupted) =>
        Object.keys(continuations).map(
          (then) => [from, to, interrupted, then] as const,
        ),
      ),
    ),
  )("%s to %s, %s; then %s", async (from, to, interrupted, then) => {
    const { run, payer } = continuations[then];
    const { id } = await volume(from, new Date());
    await reconcile(id, from);
    await pass(id, 4);
    await beginComputeVolumeFundingTransition(id, to);
    interruptions[interrupted]();
    await expect(
      work(id, "funding_transition", { funding_mode: to }),
    ).rejects.toThrow();
    await pass(id, 1);
    // (the site's periodic record, queued earlier, runs before the retry)
    await work(id, "record_site_usage");
    await pass(id, 1);
    await run(id, to);
    const expected = {
      "account-prepaid": 0,
      "account-postpaid": 0,
      "site-funded": 0,
    };
    expected[from] += 1.44;
    expected[payer(from, to)] += 0.72;
    const after = await row(id);
    expect(after.funding_mode).toBe(payer(from, to));
    expect(after.metadata.billing.pending_funding_mode ?? null).toBeNull();
    expect(after.metadata.billing.switch_at).toBeUndefined();
    if (then !== "deleted") {
      expect(after.billing_state).toBe(
        after.funding_mode === "site-funded"
          ? "site-funded-storage"
          : "storage",
      );
      // (an account that pays has a purchase open)
      expect((await purchases(id)).filter((r) => r.cost == null)).toHaveLength(
        after.funding_mode === "site-funded" ? 0 : 1,
      );
      await expectLateCallsIgnored(id);
      await remove(id);
    }
    expect((await row(id)).billing_state).toBe("closed");
    expect(await paid(id)).toEqual(expected);
    await expectLateCallsIgnored(id);
  });

  it("another request instead, once the first has closed the old purchase: the old funding is billed until then, the newest from then", async () => {
    const { id, owner } = await volume("account-prepaid", new Date());
    await makeAdmin(owner);
    await reconcile(id, "account-prepaid");
    await pass(id, 4);
    await request(id, owner, "account-postpaid");
    interruptions["the reply to a committed close lost"]();
    await runQueued(id, 1);
    // (refused, by the API and in the write itself, while one is pending)
    await expect(request(id, owner, "site-funded")).rejects.toThrow(/pending/);
    expect(
      await beginComputeVolumeFundingTransition(id, "site-funded"),
    ).toBeUndefined();
    // (written by some other means)
    await setPending(id, "site-funded");
    await pass(id, 2);
    await sweep(id);
    await remove(id);
    expect(await paid(id)).toEqual({
      "account-prepaid": 1.44,
      "account-postpaid": 0,
      "site-funded": 0.72,
    });
    await expectLateCallsIgnored(id);
  });

  it("the old funding's billing reconciled meanwhile: the switch that has begun is left alone", async () => {
    const { id } = await volume("account-prepaid", new Date());
    await reconcile(id, "account-prepaid");
    await pass(id, 4);
    await beginComputeVolumeFundingTransition(id, "account-postpaid");
    const stale = await row(id);
    interruptions["the close never arrived"]();
    await work(id, "funding_transition", {
      funding_mode: "account-postpaid",
    }).catch(() => {});
    const before = await row(id);
    const calls = billingCalls(id).length;
    await reconcile(id, "account-prepaid");
    expect(billingCalls(id)).toHaveLength(calls);
    expect(await row(id)).toEqual(before);
    // (nor does an older snapshot, written back, lose its time)
    await updateComputeVolume(id, { metadata: stale.metadata });
    expect((await row(id)).metadata).toEqual(before.metadata);
  });

  it("before the volume was ready: billed from then, and switched at a new time", async () => {
    const { id } = await volume("account-prepaid", new Date());
    await getPool().query(
      "UPDATE compute_volumes SET ready_at=NULL, state='requested' WHERE id=$1",
      [id],
    );
    await beginComputeVolumeFundingTransition(id, "account-postpaid");
    interruptions["the reply to a committed close lost"]();
    await work(id, "funding_transition", {
      funding_mode: "account-postpaid",
    }).catch(() => {});
    expect((await row(id)).metadata.billing.switch_at).toBeTruthy();
    await pass(id, 1);
    await work(id, "provision_volume");
    expect(await charges(id)).toEqual([[0.36, null]]);
    await pass(id, 4);
    await sweep(id);
    await pass(id, 2);
    await remove(id);
    expect(await paid(id)).toEqual({
      "account-prepaid": 1.44,
      "account-postpaid": 0.72,
      "site-funded": 0,
    });
  });

  it.each(
    (["account-prepaid", "site-funded"] as const).flatMap((to) =>
      Object.keys(continuations).map((then) => [to, then] as const),
    ),
  )(
    "from postpaid to %s, over the end of a month; then %s",
    async (to, then) => {
      const { run, payer } = continuations[then];
      const now = new Date();
      const monthStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
      const hours = Math.ceil((now.valueOf() - monthStart + 60_000) / HOUR);
      for (const interrupted of [
        "the reply to a committed close lost",
        "the close never arrived",
      ]) {
        const { id } = await volume("account-postpaid", new Date());
        await reconcile(id, "account-postpaid");
        await pass(id, 4);
        await beginComputeVolumeFundingTransition(id, to);
        interruptions[interrupted]();
        await expect(
          work(id, "funding_transition", { funding_mode: to }),
        ).rejects.toThrow();
        // (the switch's time is now in the last month)
        await pass(id, hours);
        await run(id, to);
        if (then !== "deleted") await remove(id);
        const total = await paid(id);
        const expected = {
          "account-prepaid": 0,
          "account-postpaid": 1.44,
          "site-funded": 0,
        };
        expected[payer("account-postpaid", to)] += 0.36 * hours;
        // (each month's part is rounded to a cent)
        for (const mode of Object.keys(expected))
          expect(Math.abs(total[mode] - expected[mode])).toBeLessThan(0.03);
        await expectLateCallsIgnored(id);
      }
    },
  );
});

describe("a call to open a purchase that arrives after its terms are over", () => {
  afterEach(billingUp);

  it("the first one ever, after the deletion: refused, so nothing is left open", async () => {
    const { id } = await volume("account-prepaid", new Date());
    openOnce(async () => {
      throw new Error("the account's bay didn't answer");
    });
    await reconcile(id, "account-prepaid").catch(() => {});
    await pass(id, 4);
    await remove(id);
    expect(await row(id)).toMatchObject({
      state: "deleted",
      billing_state: "closed",
    });
    const [{ opts }] = billingCalls(id);
    expect(
      await realSpend().reconcileDedicatedHostPurchaseSessionForAccount(opts),
    ).toBe(false);
    expect(await purchases(id)).toEqual([]);
  });

  it.each([
    ["later than its last change", 1000],
    ["not later than its last change (deleted by an earlier version)", 0],
  ])("a volume deleted %s: refused", async (_what, ms) => {
    const { id } = await volume("account-prepaid", new Date());
    await reconcile(id, "account-prepaid");
    await getPool().query(
      `UPDATE compute_volumes SET desired_state='deleted', state='deleted', billing_state='storage',
         deleted_at=created_at+make_interval(secs => $2::float/1000) - interval '1 millisecond' WHERE id=$1`,
      [id, ms],
    );
    await closeDeletedComputeVolumeBilling();
    expect(await charges(id)).toEqual([[0.36, 0]]);
    await expectLateCallsIgnored(id);
    expect(await charges(id)).toEqual([[0.36, 0]]);
  });

  it("while the volume is switched back from the site: the site's hours aren't charged to the account", async () => {
    const { id } = await volume("account-prepaid", new Date());
    await reconcile(id, "account-prepaid");
    const [{ opts: old }] = billingCalls(id);
    await pass(id, 4);
    await switchTo(id, "site-funded");
    await pass(id, 3);
    // (after the switch has closed what might be open, before it opens)
    openOnce(async (opts) => {
      const real = realSpend().reconcileDedicatedHostPurchaseSessionForAccount;
      expect(await real(old)).toBe(false);
      return await real(opts);
    });
    await switchTo(id, "account-prepaid");
    await pass(id, 2);
    await remove(id);
    expect(await paid(id)).toEqual({
      "account-prepaid": 2.16,
      "account-postpaid": 0,
      "site-funded": 1.08,
    });
  });
});

describe("a deletion interrupted while it closes the billing", () => {
  afterEach(billingUp);

  it.each([
    ["the open of what is owed", true],
    ["the final close", false],
  ])(
    "%s committed, its reply lost: finished by the next pass, nothing charged twice",
    async (_what, open) => {
      const { id } = await volume("account-prepaid", new Date());
      await reconcile(id, "account-prepaid");
      await pass(id, 4);
      await reprice(id, rate("0.18"));
      await pass(id, 2);
      await (open ? openOnce : closeOnce)(async (opts) => {
        if (open)
          await realSpend().reconcileDedicatedHostPurchaseSessionForAccount(
            opts,
          );
        else
          await realSpend().closeDedicatedHostPurchaseSessionForAccount(opts);
        throw replyLost();
      });
      await remove(id);
      expect((await row(id)).billing_state).not.toBe("closed");
      await pass(id, 3);
      await closeDeletedComputeVolumeBilling();
      expect((await row(id)).billing_state).toBe("closed");
      expect(await charges(id)).toEqual([
        [0.36, 1.44],
        [0.18, 0.36],
      ]);
      await expectLateCallsIgnored(id);
    },
  );
});

it("a change takes effect after the last one, even if that is later than the database's time", async () => {
  const { id } = await volume("account-prepaid");
  const later = new Date(Date.now() + HOUR);
  expect(
    await volumeDb.nextVolumeTermsTime({
      ...(await row(id)),
      resized_at: later,
    }),
  ).toEqual(new Date(later.valueOf() + 1));
  // (and after what the site has recorded)
  const recorded = { ...(await row(id)), billing_updated_at: later };
  expect(
    await volumeDb.nextVolumeTermsTime({
      ...recorded,
      funding_mode: "site-funded",
    }),
  ).toEqual(new Date(later.valueOf() + 1));
  near(
    (await volumeDb.nextVolumeTermsTime(recorded)).valueOf() / 1000,
    Date.now() / 1000,
  );
});

it("the site's usage and how far it got are written together: a failure between them records no time twice", async () => {
  const { id } = await volume("site-funded");
  await getPool().query(`
    CREATE OR REPLACE FUNCTION test_no_checkpoint() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN RAISE EXCEPTION 'connection lost'; END $$`);
  await getPool().query(`
    CREATE TRIGGER test_no_checkpoint BEFORE UPDATE OF billing_updated_at ON compute_volumes
      FOR EACH ROW WHEN (NEW.id = '${id}') EXECUTE FUNCTION test_no_checkpoint()`);
  try {
    await sweep(id);
  } finally {
    await getPool().query("DROP TRIGGER test_no_checkpoint ON compute_volumes");
  }
  await pass(id, 1);
  await sweep(id);
  near((await siteUsage(id)).s, 5 * 3600);
});
