/*
 * This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 * License: MS-RSL - see LICENSE.md for details
 */

// A volume's account purchases cover each moment once: when its terms change
// (a funding switch, a new rate or pricing snapshot), the open purchase ends
// and the next begins at the change, never at ready_at, kept across retries.
// Real worker, spend and purchases on PGlite; only the provider is mocked.

import { randomUUID } from "node:crypto";
import getPool from "@cocalc/database/pool";
import { before, after } from "@cocalc/server/test";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import { handleComputeWork } from "../worker";
import { getComputeVolumeById } from "../volume-db";
import { billingWithVolumeRate } from "../volume-billing-terms";
import { resizeProviderComputeVolume } from "../provider";

jest.mock("@cocalc/server/project-host/admission", () =>
  require("./__tests__/policy-source").mockPolicySource(),
);
jest.mock("@cocalc/database/settings/server-settings", () => ({
  getServerSettings: async () => ({}),
}));
jest.mock("@cocalc/server/bay-directory", () => ({
  resolveAccountHomeBay: async () => ({
    home_bay_id: require("@cocalc/server/bay-config").getConfiguredBayId(),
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

/** What the resize API writes: the new rate, taking effect at `at`. */
async function newRate(id: string, r: Record<string, any>, at = new Date()) {
  const v = (await getComputeVolumeById(id))!;
  await getPool().query(
    "UPDATE compute_volumes SET desired_size_gb=$2, metadata=$3 WHERE id=$1",
    [
      id,
      v.size_gb + 10,
      JSON.stringify({
        ...v.metadata,
        billing: billingWithVolumeRate(v.metadata?.billing, r, at),
      }),
    ],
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

describe("a rate change re-rates only from the change", () => {
  it("resize up (0.36/h to 0.72/h after 4 h): 1.44 for the first 4 h, the new rate from the change", async () => {
    const { id } = await volume("account-prepaid");
    await reconcile(id, "account-prepaid");
    await newRate(id, rate("0.72"));
    await work(id, "resize_volume");
    const rows = await purchases(id);
    expect(rows).toHaveLength(2);
    near(rows[0].start_ago, 4 * 3600);
    near(rows[0].end_ago, 0);
    expect(rows[0].cost).toBeCloseTo(1.44, 2);
    expect(rows[1]).toMatchObject({ rate: 0.72, cost: null, end_ago: null });
    near(rows[1].start_ago, 0);
    expectNoOverlap(rows);
  });

  it("a lower rate (0.36/h to 0.18/h): the 4 h already used stay at 0.36", async () => {
    const { id } = await volume("account-prepaid");
    await reconcile(id, "account-prepaid");
    await newRate(id, rate("0.18"));
    await work(id, "resize_volume");
    const rows = await purchases(id);
    expect(rows).toHaveLength(2);
    expect(rows[0].cost).toBeCloseTo(1.44, 2);
    expect(rows[1]).toMatchObject({ rate: 0.18, cost: null });
    near(rows[1].start_ago, 0);
    expectNoOverlap(rows);
  });

  it("a new pricing snapshot at the same rate: the open purchase is closed at the change, not zeroed", async () => {
    const { id } = await volume("account-prepaid");
    await reconcile(id, "account-prepaid");
    await newRate(id, rate("0.36", 2));
    await work(id, "resize_volume");
    const rows = await purchases(id);
    expect(rows).toHaveLength(2);
    near(rows[0].end_ago, 0);
    expect(rows[0].cost).toBeCloseTo(1.44, 2);
    near(rows[1].start_ago, 0);
    expectNoOverlap(rows);
  });

  it("repeated changes (at 2 h ago, then now): each purchase covers only its own span", async () => {
    const { id } = await volume("account-prepaid");
    await reconcile(id, "account-prepaid");
    await newRate(id, rate("0.72"), new Date(Date.now() - 2 * HOUR));
    await work(id, "resize_volume");
    await newRate(id, rate("1.08"));
    await work(id, "resize_volume");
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
    const { id } = await volume(
      "account-postpaid",
      new Date(monthStart.valueOf() - HOUR),
    );
    await reconcile(id, "account-postpaid");
    await newRate(id, rate("0.72"));
    await work(id, "resize_volume");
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

  it("prepaid to postpaid: the two purchases don't overlap", async () => {
    const { id } = await volume("account-prepaid");
    await reconcile(id, "account-prepaid");
    await switchTo(id, "account-postpaid");
    const rows = await purchases(id);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ lane: "prepaid" });
    expect(rows[0].cost).toBeCloseTo(1.44, 2);
    expect(rows[1]).toMatchObject({ lane: "credit", cost: null });
    near(rows[1].start_ago, 0);
    expectNoOverlap(rows);
  });

  it("a switch whose purchase fails to open, retried later: it starts at the original switch time", async () => {
    const { id } = await volume("site-funded");
    await reconcile(id, "site-funded");
    // (the new funding's purchase can't be opened yet: no pricing snapshot)
    await getPool().query(
      "UPDATE compute_volumes SET metadata=metadata #- '{billing,rate,pricing_snapshot}' WHERE id=$1",
      [id],
    );
    await expect(switchTo(id, "account-prepaid")).rejects.toThrow(
      "no pricing snapshot",
    );
    const switchedAt = Date.parse(
      (await getComputeVolumeById(id))!.metadata.billing.funding_since,
    );
    expect(Number.isFinite(switchedAt)).toBe(true);
    // (an hour later in effect: the switch is backdated an hour, then the
    //  snapshot is back and the same work is retried)
    const earlier = new Date(switchedAt - HOUR).toISOString();
    await getPool().query(
      `UPDATE compute_volumes SET metadata=jsonb_set(jsonb_set(metadata,'{billing,funding_since}',to_jsonb($2::text)),
         '{billing,rate,pricing_snapshot}',$3::jsonb) WHERE id=$1`,
      [id, earlier, JSON.stringify(snapshot(1))],
    );
    await switchTo(id, "account-prepaid");
    const rows = await purchases(id);
    expect(rows).toHaveLength(1);
    // (from the switch, an hour ago: not from ready_at, 4 h ago, nor now)
    near(rows[0].start_ago, 3600);
  });
});
