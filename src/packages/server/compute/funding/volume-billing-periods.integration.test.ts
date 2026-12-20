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

import { randomUUID } from "node:crypto";
import getPool from "@cocalc/database/pool";
import { before, after } from "@cocalc/server/test";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import { enqueueUnappliedVolumeTerms, handleComputeWork } from "../worker";
import * as computeDb from "../db";
import * as spend from "@cocalc/server/project-host/spend";
import {
  getComputeVolumeById,
  setComputeVolumeBillingRate,
  updateComputeVolume,
} from "../volume-db";
import { resizeProviderComputeVolume } from "../provider";
import {
  resizeVolume,
  setVolumeFundingMode,
} from "@cocalc/server/conat/api/compute";
import { estimateDedicatedHostRate } from "@cocalc/server/project-host/spend";

jest.mock("@cocalc/server/project-host/admission", () => ({
  ...require("./__tests__/policy-source").mockPolicySource(),
  // (the owner may resize: admission isn't what is tested here)
  assertDedicatedHostAdmissionForAccount: async () => undefined,
}));
jest.mock("@cocalc/database/settings/server-settings", () => ({
  getServerSettings: async () => ({}),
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
    max_volumes_per_account: 10,
  }),
}));
jest.mock("../provider", () => ({
  ensureProviderComputeVolume: jest.fn(),
  inspectProviderComputeVolume: jest.fn(),
  resizeProviderComputeVolume: jest.fn(),
  deleteProviderComputeVolume: jest.fn(),
  detachProviderComputeHomeVolume: jest.fn(),
}));

beforeAll(async () => await before({ noConat: true }), 60_000);
afterAll(after);
beforeEach(() => {
  jest.clearAllMocks();
  (resizeProviderComputeVolume as jest.Mock).mockResolvedValue(undefined);
});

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
     VALUES ($1,'home',$2,$3,'gcp','us-central1','us-central1-a','home',$4,'cocalc-vol-p',10,10,10,'ready','ready','detached',0,NOW(),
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
const switchTo = reconcile;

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
async function runQueued(id: string) {
  const { rows } = await getPool().query(
    `DELETE FROM compute_resource_work WHERE resource_id=$1 AND state='queued'
     RETURNING action, payload`,
    [id],
  );
  for (const w of rows) await work(id, w.action, w.payload ?? {});
  return rows.map((w) => w.action);
}

/** A rate change that took effect `hoursAgo` hours ago (as the API's write,
 * moved back in time). */
async function rateChangedAgo(
  id: string,
  r: Record<string, any>,
  hoursAgo: number,
) {
  await setComputeVolumeBillingRate(id, r);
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
    (estimateDedicatedHostRate as jest.Mock).mockResolvedValueOnce(
      rate("0.72"),
    );
    await resizeVolume({
      account_id: owner,
      id_or_name: id,
      size_gb: 20,
      idempotency_key: randomUUID(),
    } as any);
    await getPool().query(
      "UPDATE compute_volumes SET size_gb=20, effective_size_gb=20 WHERE id=$1",
      [id],
    );
    expect(await purchases(id)).toHaveLength(1);
    // (the retried work: the size is already as asked)
    await runQueued(id);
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
      size_gb: 20,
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

  it("even with the switch time lost, a new purchase never starts before the last one ended", async () => {
    const { id } = await volume("account-prepaid");
    await reconcile(id, "account-prepaid");
    await breakSnapshot(id);
    await expect(switchTo(id, "account-postpaid")).rejects.toThrow(
      "no pricing snapshot",
    );
    // (lost by some other means)
    await getPool().query(
      "UPDATE compute_volumes SET metadata=metadata #- '{billing,funding_since}' WHERE id=$1",
      [id],
    );
    await restoreSnapshot(id);
    await switchTo(id, "account-postpaid");
    const rows = await purchases(id);
    expect(rows).toHaveLength(2);
    expect(rows[0].cost).toBeCloseTo(1.44, 2);
    expectNoOverlap(rows);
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
    // (the running one finishes; the worker then checks for unapplied terms)
    await getPool().query(
      "UPDATE compute_resource_work SET state='done' WHERE id=$1",
      [active],
    );
    await enqueueUnappliedVolumeTerms(id);
    expect(await runQueued(id)).toEqual(["resize_volume"]);
    const rows = await purchases(id);
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({ rate: 0.18, cost: null });
    near(rows[1].start_ago, 0, 60);
    // (applied: nothing more to queue)
    await enqueueUnappliedVolumeTerms(id);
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

it("a funding switch that fails before it is recorded: its pending request is dropped, so another can be made", async () => {
  const { id, owner } = await volume("account-prepaid");
  await reconcile(id, "account-prepaid");
  await setVolumeFundingMode({
    account_id: owner,
    id_or_name: id,
    funding_mode: "account-postpaid",
    idempotency_key: randomUUID(),
  } as any);
  (
    spend.closeDedicatedHostPurchaseSessionForAccount as jest.Mock
  ).mockRejectedValueOnce(new Error("the old purchase couldn't be closed"));
  await runQueued(id).catch(() => {});
  jest.restoreAllMocks();
  const after = (await getComputeVolumeById(id))!;
  expect(after.funding_mode).toBe("account-prepaid");
  expect(after.metadata.billing.pending_funding_mode ?? null).toBeNull();
  // (a switch to another target is accepted again)
  await expect(
    setVolumeFundingMode({
      account_id: owner,
      id_or_name: id,
      funding_mode: "site-funded",
      idempotency_key: randomUUID(),
    } as any),
  ).rejects.toThrow(/site admin/);
  await expect(
    setVolumeFundingMode({
      account_id: owner,
      id_or_name: id,
      funding_mode: "account-postpaid",
      idempotency_key: randomUUID(),
    } as any),
  ).resolves.toBeTruthy();
});
