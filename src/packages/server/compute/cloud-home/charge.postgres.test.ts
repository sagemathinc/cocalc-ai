/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// From the days that the storage meter recorded to the owner's purchases, on a real
// database with the real ledger.

import { randomUUID } from "node:crypto";
import { createMonthStatements } from "@cocalc/server/purchases/statements/create-statements";
import { resetTestMessages, testMessages } from "@cocalc/server/messages/send";
import { after, before, getPool } from "@cocalc/server/test";
import { cloudHomeUsdPerHour } from "@cocalc/util/consts/cloud-home-price";
import * as spend from "@cocalc/server/project-host/spend";
import { chargeCloudHomes, payerChanged } from "./charge";
import { DAY_MS, dayOf } from "./storage-rule";

const GB = 1e9;
const HOUR = 3_600_000;
const query = async (sql: string, values: unknown[] = []) =>
  (await getPool().query(sql, values)).rows;

beforeAll(async () => {
  await before({ noConat: true });
}, 60_000);
afterAll(after);
beforeEach(async () => {
  await query("DELETE FROM compute_cloud_volumes");
  await query("DELETE FROM purchases");
  await query("DELETE FROM admin_alert_state");
  await resetTestMessages();
});

/** Day 0 of these tests is 10 days ago; day 9 is yesterday. */
const DAY0 = dayOf(Date.now()) - 10;
const at = (day: number, hour = 0) =>
  new Date((DAY0 + day) * DAY_MS + hour * HOUR);

async function makeHome(funding_mode = "account-prepaid", owner?: string) {
  const [id, vm] = [randomUUID(), randomUUID()];
  if (!owner) {
    owner = randomUUID();
    await query(
      `INSERT INTO accounts (account_id, email_address, created)
       VALUES ($1::uuid, $1::text || '@example.com', NOW())`,
      [owner],
    );
  }
  await query(
    `INSERT INTO compute_vms
       (id, name, owner_account_id, owning_bay_id, state, desired_state,
        funding_mode, instance_generation, created_at)
     VALUES ($1, 'box', $2, 'bay-0', 'stopped', 'stopped', $3, 1, NOW())`,
    [vm, owner, funding_mode],
  );
  await query(
    `INSERT INTO compute_cloud_volumes
       (id, vm_id, owner_account_id, owning_bay_id, role, bucket, region, state,
        head_generation, charge_from, created_at, updated_at)
     VALUES ($1, $2, $3, 'bay-0', 'home', 'b', 'weur', 'ready', 1, $4, NOW(), NOW())`,
    [id, vm, owner, at(0)],
  );
  return { id, vm, owner };
}
type Home = Awaited<ReturnType<typeof makeHome>>;

/** what the meter recorded for a day */
const record = (home: Home, day: number, gb: number, price = "0.05") =>
  query(
    `INSERT INTO compute_cloud_volume_storage_days
       (volume_id, day, owner_account_id, measured_bytes, measured_at,
        billed_bytes, usd_per_gb_month)
     VALUES ($1, DATE '1970-01-01' + $2::int, $3, $4, NOW(), $4, $5)`,
    [home.id, DAY0 + day, home.owner, gb * GB, price],
  );
const setVm = (home: Home, set: string, ...values: unknown[]) =>
  query(`UPDATE compute_vms SET ${set} WHERE id=$1`, [home.vm, ...values]);
const setVolume = (home: Home, set: string, ...values: unknown[]) =>
  query(`UPDATE compute_cloud_volumes SET ${set} WHERE id=$1`, [
    home.id,
    ...values,
  ]);
const row = async (home: Home) =>
  (
    await query("SELECT * FROM compute_cloud_volumes WHERE id=$1", [home.id])
  )[0];

/** [from, to, dollars per hour] of what was bought, without what took no time. */
async function bought(home: Home) {
  const rows = await query(
    `SELECT period_start, period_end, cost_per_hour, description FROM purchases
      WHERE account_id=$1 AND tag='dedicated-host:' || $2::text
      ORDER BY period_start, id`,
    [home.owner, home.id],
  );
  return rows
    .filter(
      ({ period_start: a, period_end: b }) => !b || Number(a) !== Number(b),
    )
    .map(({ period_start, period_end, cost_per_hour }) => [
      period_start,
      period_end,
      Number(cost_per_hour),
    ]);
}
const rate = (gb: number, price = "0.05") =>
  Number(cloudHomeUsdPerHour(gb * GB, price));
const pass = async (day: number, hour = 0) =>
  expect(await chargeCloudHomes({ now: at(day, hour) })).toEqual([]);

test("each size and price for its own time, however often and late it runs", async () => {
  const often = await makeHome();
  const late = await makeHome();
  const days: [number, number, string?][] = [
    [1, 20],
    [2, 20],
    [3, 25],
    [4, 25, "0.06"],
    // (the 5th wasn't measured)
    [6, 10],
    [7, 10],
  ];
  const expected = [
    [at(1), at(3), rate(20)],
    [at(3), at(4), rate(25)],
    [at(4), at(5), rate(25, "0.06")],
    [at(6), null, rate(10)],
  ];
  for (const [day, gb, price] of days) await record(often, day, gb, price);
  await setVolume(late, "owning_bay_id='elsewhere'");
  for (const [day, hour] of [
    [0, 5],
    [1, 0],
    [1, 7],
    [2, 0],
    [3, 1],
    [3, 1],
    [4, 9],
    [5, 2],
    [5, 20],
    [6, 0],
    [7, 12],
  ]) {
    await pass(day, hour);
  }
  expect(await bought(often)).toEqual(expected);
  expect(await row(often)).toMatchObject({
    billing_state: "open",
    charged_through: at(6),
  });
  // another one, only at the end
  for (const [day, gb, price] of days) await record(late, day, gb, price);
  await setVolume(late, "owning_bay_id='bay-0'");
  await pass(7, 12);
  expect(await bought(late)).toEqual(expected);
  // nothing overlaps, or is asked for twice, if a hub died before it wrote how far it is
  await setVolume(late, "charged_through=$2", at(3));
  await pass(7, 13);
  await setVolume(late, "charged_through=NULL");
  await pass(7, 14);
  const [first, second, third, last] = await bought(late);
  expect([first, second, third, last]).toEqual(expected);
});

test("what the owner sees of it", async () => {
  const home = await makeHome("account-postpaid");
  await record(home, 9, 30);
  await pass(9, 1);
  const [{ description }] = await query(
    "SELECT description FROM purchases WHERE account_id=$1",
    [home.owner],
  );
  expect(description).toMatchObject({
    resource_kind: "compute-volume",
    product_kind: "virtual-machine",
    host_name: "VM cloud drive: box",
    funding_lane: "credit",
    billing_state: "stopped",
    pricing_snapshot: { configuration: { disk_gb: 30 } },
  });
});

test("nothing is charged after the deletion, however late this runs", async () => {
  const home = await makeHome();
  const unsaved = await makeHome();
  for (const day of [1, 2, 3]) await record(home, day, 20);
  await pass(2, 1);
  for (const h of [home, unsaved]) {
    await setVolume(
      h,
      `state='deleting', password_encrypted=NULL, delete_reason='vm-delete',
       delete_requested_by=owner_account_id, delete_requested_at=$2,
       billing_state='open'`,
      at(2, 6),
    );
  }
  await pass(3, 9);
  expect(await bought(home)).toEqual([[at(1), at(2, 6), rate(20)]]);
  expect(await row(home)).toMatchObject({ billing_state: "closed" });
  expect(await bought(unsaved)).toEqual([]);
  // (it isn't looked at any more)
  await setVolume(home, "charged_through=NULL");
  await pass(4);
  expect((await row(home)).charged_through).toBeNull();
});

test("a deleted VM ends it as well", async () => {
  const home = await makeHome();
  for (const day of [1, 2, 3]) await record(home, day, 20);
  await pass(2, 1);
  await setVm(home, "deleted_at=$2", at(2, 3));
  await pass(3, 9);
  expect(await bought(home)).toEqual([[at(1), at(2, 3), rate(20)]]);
  expect(await row(home)).toMatchObject({ billing_state: "closed" });
});

/** Who pays changes, as transitionVmFunding stores it. */
async function setPayer(home: Home, funding_mode: string, when: Date) {
  const [{ before, billing }] = await query(
    "SELECT funding_mode AS before, metadata->'billing' AS billing FROM compute_vms WHERE id=$1",
    [home.vm],
  );
  await setVm(home, "funding_mode=$2, metadata=$3", funding_mode, {
    billing: {
      ...billing,
      ...payerChanged(billing ?? {}, {
        until: when.toISOString(),
        funding_mode: before,
      }),
    },
  });
}

test("each hour is paid by whoever paid for the VM then, however late it runs", async () => {
  const often = await makeHome();
  const late = await makeHome();
  await setVolume(late, "owning_bay_id='elsewhere'");
  const sizes = [20, 20, 25, 25, 30];
  for (const home of [often, late]) {
    for (const [i, gb] of sizes.entries()) await record(home, i + 1, gb);
  }
  for (const [mode, when] of [
    // (on the same day as the size)
    ["site-funded", at(3, 6)],
    ["account-postpaid", at(4, 6)],
    ["account-prepaid", at(5, 7)],
  ] as [string, Date][]) {
    await pass(dayOf(Number(when)) - DAY0, 1);
    for (const home of [often, late]) await setPayer(home, mode, when);
  }
  await setVolume(late, "owning_bay_id='bay-0'");
  for (let i = 0; i < 2; i++) {
    await pass(5, 8 + i);
    for (const home of [often, late]) {
      expect(await bought(home)).toEqual([
        [at(1), at(3), rate(20)],
        [at(3), at(3, 6), rate(25)],
        [at(4, 6), at(5), rate(25)],
        [at(5), at(5, 7), rate(30)],
        [at(5, 7), null, rate(30)],
      ]);
      const lanes = await query(
        `SELECT description->>'funding_lane' AS lane FROM purchases
          WHERE account_id=$1 AND period_start IS DISTINCT FROM period_end
          ORDER BY period_start`,
        [home.owner],
      );
      expect(lanes.map(({ lane }) => lane)).toEqual([
        "prepaid",
        "prepaid",
        "credit",
        "credit",
        "prepaid",
      ]);
    }
  }
});

test("a VM that the site pays for has no purchase, and one that it stops paying for has", async () => {
  const home = await makeHome("site-funded");
  for (const day of [1, 2]) await record(home, day, 20);
  await pass(1, 6);
  await pass(1, 9);
  expect(await bought(home)).toEqual([]);
  expect((await row(home)).billing_state).toBe("closed");
  await setPayer(home, "account-prepaid", at(1, 12));
  await pass(2, 1);
  expect(await bought(home)).toEqual([[at(1, 12), null, rate(20)]]);
});

const requestDeletionAt = (home: Home, when: Date) =>
  setVolume(
    home,
    `state='deleting', password_encrypted=NULL, delete_reason='vm-delete',
     delete_requested_by=owner_account_id, delete_requested_at=$2,
     billing_state='open'`,
    when,
  );

/** The first day of a month, as many months ago. */
const monthStart = (ago: number) => {
  const now = new Date();
  const first = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - ago, 1);
  return dayOf(first) - DAY0;
};

/** Something that happens before the next purchase is opened. */
function beforeNextPurchase(run: () => Promise<unknown>) {
  const real = spend.reconcileDedicatedHostPurchaseSessionForAccount;
  return jest
    .spyOn(spend, "reconcileDedicatedHostPurchaseSessionForAccount")
    .mockImplementationOnce(async (opts) => {
      await run();
      return await real(opts);
    });
}

test("deleted between the read and the opening: the purchase ends at the deletion", async () => {
  const home = await makeHome();
  await record(home, 1, 20);
  beforeNextPurchase(() => requestDeletionAt(home, at(1, 6)));
  await pass(1, 7);
  expect(await row(home)).toMatchObject({ billing_state: "open" });
  await pass(1, 8);
  expect(await bought(home)).toEqual([[at(1), at(1, 6), rate(20)]]);
  expect(await row(home)).toMatchObject({ billing_state: "closed" });
});

test("a hub that was held up doesn't open a purchase once the last one is closed", async () => {
  const home = await makeHome();
  await record(home, 1, 20);
  beforeNextPurchase(async () => {
    await requestDeletionAt(home, at(1, 6));
    // (another hub, that charges it to its end meanwhile, and removes the row)
    await pass(1, 7);
    await query("DELETE FROM compute_cloud_volumes WHERE id=$1", [home.id]);
  });
  expect(await chargeCloudHomes({ now: at(1, 7) })).toEqual([home.id]);
  expect(await bought(home)).toEqual([[at(1), at(1, 6), rate(20)]]);
});

test("a hub that died before it noted the end makes that good", async () => {
  const home = await makeHome();
  await record(home, 1, 20);
  await pass(1, 1);
  await requestDeletionAt(home, at(1, 6));
  await pass(1, 7);
  await setVolume(home, "billing_state='open', charged_through=$2", at(1));
  await pass(1, 8);
  expect(await bought(home)).toEqual([[at(1), at(1, 6), rate(20)]]);
  expect(await row(home)).toMatchObject({ billing_state: "closed" });
});

test("the next day is recorded already, and the drive is deleted before midnight: that day is free", async () => {
  for (const mode of ["account-prepaid", "account-postpaid"]) {
    const home = await makeHome(mode);
    await record(home, 1, 20);
    await pass(1, 1);
    // (the second measurement, in the evening of the drive's first day)
    await record(home, 2, 25);
    await pass(1, 23);
    await requestDeletionAt(home, at(1, 23.5));
    for (const hour of [23.75, 25, 49]) await pass(1, hour);
    expect(await bought(home)).toEqual([[at(1), at(1, 23.5), rate(20)]]);
    expect(await row(home)).toMatchObject({ billing_state: "closed" });
  }
});

test("a day that begins after the drive was deleted is not charged", async () => {
  const home = await makeHome();
  await record(home, 1, 20);
  await requestDeletionAt(home, at(0, 20));
  await pass(1, 2);
  expect(await bought(home)).toEqual([]);
  expect(await row(home)).toMatchObject({ billing_state: "closed" });
});

test("a record that shows only after a pass had looked at that day is charged in full", async () => {
  const home = await makeHome();
  await record(home, 1, 20);
  await pass(1, 1);
  await pass(2, 1);
  expect(await bought(home)).toEqual([[at(1), at(2), rate(20)]]);
  await record(home, 2, 25);
  await pass(2, 2);
  expect(await bought(home)).toEqual([
    [at(1), at(2), rate(20)],
    [at(2), null, rate(25)],
  ]);
});

test("a day keeps the price it was recorded with; days without a price are free", async () => {
  const home = await makeHome();
  // (the price was removed on day 1, and another one set on day 3)
  await record(home, 1, 20, "0.05");
  await record(home, 2, 20, "0.05");
  await record(home, 4, 20, "0.09");
  await pass(4, 1);
  expect(await bought(home)).toEqual([
    [at(1), at(3), rate(20)],
    [at(4), null, rate(20, "0.09")],
  ]);
});

(process.env.COCALC_TEST_USE_PGLITE ? test.skip : test)(
  "two hubs at the same moment buy each hour once",
  async () => {
    const homes = [await makeHome(), await makeHome("account-postpaid")];
    for (const home of homes) {
      for (const [day, gb] of [
        [1, 20],
        [2, 25],
        [4, 30],
      ])
        await record(home, day, gb);
    }
    for (const hour of [1, 2]) {
      await Promise.all([1, 2, 3].map(() => pass(4, hour)));
      for (const home of homes) {
        expect(await bought(home)).toEqual([
          [at(1), at(2), rate(20)],
          [at(2), at(3), rate(25)],
          [at(4), null, rate(30)],
        ]);
        const [{ open }] = await query(
          "SELECT COUNT(*)::int AS open FROM purchases WHERE account_id=$1 AND period_end IS NULL",
          [home.owner],
        );
        expect(open).toBe(1);
      }
    }
  },
);

describe("a drive that stays the same over months, in the lane credit", () => {
  const [begin, first, second] = [
    monthStart(3) + 20,
    monthStart(2),
    monthStart(1),
  ];
  const same = async (days: number) => {
    const home = await makeHome("account-postpaid");
    await setVolume(home, "charge_from=$2", at(begin));
    for (let day = begin; day < begin + days; day++)
      await record(home, day, 20);
    return home;
  };
  const months = [
    [at(begin), at(first), rate(20)],
    [at(first), at(second), rate(20)],
    [at(second), null, rate(20)],
  ];

  test("each month's purchase ends with it, so that it is on that month's bill", async () => {
    const [often, late] = [await same(70), await same(70)];
    await setVolume(late, "owning_bay_id='elsewhere'");
    for (const [day, hour] of [
      [begin, 5],
      [first - 1, 23],
      [first, 0],
      [first, 1],
      [second - 1, 12],
      [second, 2],
    ]) {
      await pass(day, hour);
    }
    expect(await bought(often)).toEqual(months);
    // (what a statement takes: purchases that have a cost)
    const costs = async (home: Home) =>
      (
        await query(
          `SELECT cost FROM purchases WHERE account_id=$1 AND cost > 0
            ORDER BY period_start`,
          [home.owner],
        )
      ).map(({ cost }) => Number(cost));
    const cost = (from: number, to: number) => (to - from) * 24 * rate(20);
    const [one, two] = await costs(often);
    expect(one).toBeCloseTo(cost(begin, first), 1);
    expect(two).toBeCloseTo(cost(first, second), 1);
    expect(await costs(often)).toHaveLength(2);
    expect(await row(often)).toMatchObject({
      billing_state: "open",
      charged_through: at(second),
    });
    const rows = async () =>
      await query("SELECT * FROM purchases WHERE account_id=$1 ORDER BY id", [
        often.owner,
      ]);
    const before = await rows();
    await pass(second, 2);
    await pass(second, 9);
    expect(await rows()).toEqual(before);
    // one late pass over all of it
    await setVolume(late, "owning_bay_id='bay-0'");
    await pass(second, 9);
    expect(await bought(late)).toEqual(months);
    expect(await costs(late)).toEqual([one, two]);
  });

  test("and its owner's account is closed: one purchase, which ends with the drive", async () => {
    // (also if no pass came since the month before, or the last one is unfinished)
    for (const passes of [[], [first, second]]) {
      const home = await same(70);
      await pass(begin, 5);
      for (const day of passes) await pass(day, 1);
      const open = await bought(home);
      await query("UPDATE accounts SET deleted=TRUE WHERE account_id=$1", [
        home.owner,
      ]);
      const ended = at(second, 30);
      await requestDeletionAt(home, ended);
      for (const hour of [31, 32]) await pass(second, hour);
      const [from] = open.at(-1)!;
      expect(await bought(home)).toEqual([
        ...open.slice(0, -1),
        [from, ended, rate(20)],
      ]);
      const [{ cost }] = await query(
        `SELECT cost FROM purchases WHERE account_id=$1 AND period_end=$2`,
        [home.owner, ended],
      );
      expect(Number(cost)).toBeCloseTo(
        ((Number(ended) - Number(from)) / HOUR) * rate(20),
        1,
      );
      // (deletion.ts removes the row then)
      expect(await row(home)).toMatchObject({ billing_state: "closed" });
    }
  });
});

describe.each(["account-prepaid", "account-postpaid"])("%s", (mode) => {
  test("a pass that comes after the month's statement: the rest is on the next one", async () => {
    // (the last two days of a month, and the first of the next one, which is over)
    const day = monthStart(1);
    const first = at(day);
    const home = await makeHome(mode);
    await setVolume(home, "charge_from=$2", at(day - 2));
    for (const [d, gb] of [
      [day - 2, 2000],
      [day - 1, 2000],
      [day, 3000],
    ])
      await record(home, d, gb);
    const statements = async () =>
      await query(
        "SELECT * FROM statements WHERE account_id=$1 AND interval='month' ORDER BY time",
        [home.owner],
      );
    // something else that is on the statement that is made at once
    await query(
      `INSERT INTO purchases (account_id, service, cost, time, description)
       VALUES ($1, 'license', 7, $2, '{"type":"license"}')`,
      [home.owner, new Date(Number(first) - HOUR)],
    );
    await createMonthStatements({ now: first, max_statements: 10 });
    const [old] = await statements();
    expect(Number(old.total_charges)).toBe(7);
    await pass(day, 1);
    await requestDeletionAt(home, at(day, 12));
    await pass(day, 13);
    const bill = [
      [at(day - 2), at(day), rate(2000)],
      [at(day), at(day, 12), rate(3000)],
    ];
    expect(await bought(home)).toEqual(bill);
    // nothing of it is on the old one, and that isn't changed
    await createMonthStatements({ now: first, max_statements: 10 });
    expect(await statements()).toEqual([old]);
    // (the next one is made when the next month is over)
    const { rows: left } = await getPool().query(
      `SELECT SUM(cost) AS cost FROM purchases
        WHERE account_id=$1 AND month_statement_id IS NULL`,
      [home.owner],
    );
    expect(Number(left[0].cost)).toBeCloseTo(
      48 * rate(2000) + 12 * rate(3000),
      1,
    );
  });

  test("a new size is charged also while the balance is below zero", async () => {
    const home = await makeHome(mode);
    await query(
      `INSERT INTO purchases (account_id, service, cost, time, description)
       VALUES ($1, 'credit', 5, NOW(), '{"type":"credit"}')`,
      [home.owner],
    );
    for (const [day, gb] of [
      [1, 20],
      [2, 25],
    ])
      await record(home, day, gb);
    await pass(1, 1);
    await pass(2, 1);
    expect(await bought(home)).toEqual([
      [at(1), at(2), rate(20)],
      [at(2), null, rate(25)],
    ]);
  });
});

test("one that can't be charged holds up no other, and admins are told after a day", async () => {
  const [broken, fine] = [await makeHome(), await makeHome()].sort((a, b) =>
    a.id < b.id ? -1 : 1,
  );
  for (const home of [broken, fine]) {
    for (const day of [1, 2]) await record(home, day, 20);
  }
  await setVolume(broken, "charge_from=$2", at(1));
  await setVm(broken, "funding_mode='nobody'");
  await query(
    `INSERT INTO accounts (account_id, email_address, groups, created)
     VALUES ($1::uuid, $1::text || '@example.com', '{admin}', NOW())`,
    [randomUUID()],
  );
  const alerts = () =>
    testMessages.filter(({ subject }) => subject.includes("isn't charged"));
  expect(await chargeCloudHomes({ now: at(1, 23) })).toEqual([broken.id]);
  expect(alerts()).toHaveLength(0);
  expect(await chargeCloudHomes({ now: at(2, 1) })).toEqual([broken.id]);
  // (it is sent without waiting for it)
  for (let i = 0; i < 50 && !alerts().length; i++) {
    await new Promise((done) => setTimeout(done, 20));
  }
  expect(alerts()).toHaveLength(1);
  // (it comes after the broken one)
  expect(broken.id < fine.id).toBe(true);
  expect(await bought(fine)).toEqual([[at(1), null, rate(20)]]);
  // it is made up for
  await setVm(broken, "funding_mode='account-prepaid'");
  await pass(2, 2);
  expect(await bought(broken)).toEqual([[at(1), null, rate(20)]]);
});
