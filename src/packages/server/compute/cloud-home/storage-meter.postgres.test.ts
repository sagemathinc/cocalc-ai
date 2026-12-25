/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The storage meter and what is billed from its records, on a real database with the
// real schema. R2 is a double.

const send = jest.fn();
jest.mock("@cocalc/backend/r2", () => ({
  ...jest.requireActual("@cocalc/backend/r2"),
  sendR2Request: (opts: any) => send(opts),
}));
const mint = jest.fn();
const retire = jest.fn(async (_opts: any) => {});
jest.mock("./credentials", () => ({
  ...jest.requireActual("./credentials"),
  mintCloudVolumeCredentials: (opts: any) => mint(opts),
  retireCloudVolumeCredentials: (opts: any) => retire(opts),
}));
jest.mock("./config", () => ({
  getCloudHomeConfig: async () => ({
    r2: { account_id: "acct", api_token: "t", parent_access_key_id: "parent" },
  }),
}));

import { randomUUID } from "node:crypto";
import { resetServerSettingsCache } from "@cocalc/database/settings/server-settings";
import { resetTestMessages, testMessages } from "@cocalc/server/messages/send";
import { after, before, getPool } from "@cocalc/server/test";
import { cloudHomeUsdPerHour } from "@cocalc/util/consts/cloud-home-price";
import { getCloudVolumeStorageBilling } from "./storage-billing";
import {
  alertUnmeteredCloudVolumes,
  NO_PRICE_SUBJECT,
  NO_SIZE_SUBJECT,
  runCloudStorageMeter,
} from "./storage-meter";
import { measureVolumeInR2 } from "./storage-listing";
import { getCloudHomeUsdPerGbMonth } from "./storage-price";
import { billedSize, DAY_MS, dayOf } from "./storage-rule";

const GB = 1e9;
const PRICE = "managed_vm_home_usd_per_gb_month";
const query = async (sql: string, values: unknown[] = []) =>
  (await getPool().query(sql, values)).rows;

async function setPrice(value?: string) {
  await query("DELETE FROM server_settings WHERE name=$1", [PRICE]);
  if (value != null) {
    await query("INSERT INTO server_settings (name, value) VALUES ($1, $2)", [
      PRICE,
      value,
    ]);
  }
  resetServerSettingsCache();
}

beforeAll(async () => {
  await before({ noConat: true });
  await query("UPDATE accounts SET groups=NULL WHERE 'admin'=ANY(groups)");
  await query(
    `INSERT INTO accounts (account_id, email_address, groups, created)
     VALUES ($1, $2, '{admin}', NOW())`,
    [ADMIN, `${ADMIN}@example.com`],
  );
}, 60_000);
afterAll(async () => {
  await setPrice();
  await after();
});
beforeEach(async () => {
  await query("DELETE FROM compute_cloud_volumes");
  await query("DELETE FROM messages");
  await query("DELETE FROM admin_alert_state");
  await resetTestMessages();
  await setPrice("0.05");
  send.mockReset();
  retire.mockClear();
  mint.mockReset().mockResolvedValue({
    access_key_id: "ak",
    secret_access_key: "sk",
    session_token: "st",
  });
});

const ADMIN = randomUUID();
const alerts = (about = "") =>
  testMessages.filter(({ subject }) => subject.includes(about));

const NOTHING = { no_price: 0, no_size: 0 };
const onPostgres =
  process.env.COCALC_TEST_USE_PGLITE === "1" ? test.skip : test;

const setVolume = (id: string, set: string) =>
  query(`UPDATE compute_cloud_volumes SET ${set} WHERE id=$1`, [id]);
/** as the request of a deletion leaves it */
const DELETING = `state='deleting', password_encrypted=NULL,
  delete_requested_at=NOW(), delete_reason='account-delete'`;
const row = async (id: string) =>
  (await query("SELECT * FROM compute_cloud_volumes WHERE id=$1", [id]))[0];
/** a volume that was saved */
async function makeVolume(set?: string) {
  const [id, vm, owner] = [randomUUID(), randomUUID(), randomUUID()];
  await query(
    `INSERT INTO compute_vms
       (id, owner_account_id, owning_bay_id, state, desired_state,
        instance_generation, created_at)
     VALUES ($1, $2, 'bay-0', 'off', 'stopped', 1, NOW())`,
    [vm, owner],
  );
  await query(
    `INSERT INTO compute_cloud_volumes
       (id, vm_id, owner_account_id, owning_bay_id, role, bucket, state,
        head_generation, first_saved_at, created_at, updated_at)
     VALUES ($1, $2, $3, 'bay-0', 'home', 'b', 'ready', 1, NOW(),
             NOW() - interval '9 days', NOW())`,
    [id, vm, owner],
  );
  if (set) await setVolume(id, set);
  return { id, vm, owner };
}

/** One whose first day is long over. (That record isn't in `records`.) */
async function makeOldVolume() {
  const volume = await makeVolume("charge_from=NOW() - interval '8 days'");
  await query(
    `INSERT INTO compute_cloud_volume_storage_days
       (volume_id, day, owner_account_id, measured_bytes, measured_at,
        billed_bytes, usd_per_gb_month)
     VALUES ($1, CURRENT_DATE - 60, $2, 1, NOW(), 1, 0.05)`,
    [volume.id, volume.owner],
  );
  return volume;
}

const records = async (id: string) =>
  (
    await query(
      `SELECT *, day - DATE '1970-01-01' AS day FROM compute_cloud_volume_storage_days
        WHERE volume_id=$1 AND day > CURRENT_DATE - 50 ORDER BY 2`,
      [id],
    )
  )
    .map((r) => ({
      day: r.day as number,
      measured: Number(r.measured_bytes),
      billed: Number(r.billed_bytes),
      price: Number(r.usd_per_gb_month),
      owner: r.owner_account_id,
    }))
    .sort((a, b) => a.day - b.day);
/** The next day: all that was recorded is a day older. */
async function nextDay(id: string) {
  // (in two steps, as two rows may never have the same day)
  for (const days of [-1000, 999]) {
    await query(
      `UPDATE compute_cloud_volume_storage_days SET day=day + $2::int
        WHERE volume_id=$1`,
      [id, days],
    );
  }
  await setVolume(
    id,
    `measure_next_at=measure_next_at - interval '1 day',
     stored_bytes_at=stored_bytes_at - interval '1 day'`,
  );
}
const due = (id: string) =>
  setVolume(id, "measure_next_at=NOW() - interval '1 minute'");
const run = (bytes: number | (() => Promise<number>), opts = {}) =>
  runCloudStorageMeter({
    // (one that never comes to an end fails, and doesn't hang)
    budget_ms: 3000,
    measure: typeof bytes === "function" ? bytes : async () => bytes,
    ...opts,
  });

describe("the size in R2", () => {
  type Objects = [string, number][];
  const xml = (prefix: string, objects: Objects, token = "", more = "") =>
    `<ListBucketResult><Name>b</Name><Prefix>${encodeURIComponent(prefix)}</Prefix><EncodingType>url</EncodingType><IsTruncated>${!!more}</IsTruncated><ContinuationToken>${token}</ContinuationToken><NextContinuationToken>${more}</NextContinuationToken>${objects
      .map(([k, n]) => `<Contents><Key>${k}</Key><Size>${n}</Size></Contents>`)
      .join("")}</ListBucketResult>`;
  const answers = (...bodies: (string | number)[]) => {
    for (const body of bodies) {
      send.mockResolvedValueOnce(
        typeof body === "number"
          ? { statusCode: body, body: Buffer.from(xml(LOCK, [], "t1")) }
          : { statusCode: 200, body: Buffer.from(body) },
      );
    }
  };
  const id = randomUUID();
  const [HEAD, LOCK] = [`vols/${id}/`, `lock/vols/${id}/`];
  const volume = { id, vm_id: null, role: "home" as const, bucket: "b" };
  const measure = (signal = new AbortController().signal) =>
    measureVolumeInR2(volume, signal);

  test("is all objects of both prefixes, on all pages, read with a credential for that", async () => {
    answers(
      xml(HEAD, [[`${HEAD}HEAD`, 100]]),
      xml(
        LOCK,
        [
          [`${LOCK}a`, 5 * GB],
          [`${LOCK}b`, 0],
        ],
        "",
        "t1",
      ),
      xml(LOCK, [[`${LOCK}c`, 7]], "t1"),
    );
    expect(await measure()).toBe(5 * GB + 107);
    const asked = send.mock.calls.map(([{ method, query, auth }]) => {
      expect(method).toBe("GET");
      expect(auth).toMatchObject({ bucket: "b", sessionToken: "st" });
      return [query.prefix, query["continuation-token"]];
    });
    expect(asked).toEqual([
      [HEAD, undefined],
      [LOCK, undefined],
      [LOCK, "t1"],
    ]);
    const about = { volume_id: id, bucket: "b", reason: "measure" };
    expect(mint).toHaveBeenCalledWith(expect.objectContaining(about));
    expect(mint.mock.calls[0][0].permission).toBeUndefined();
    expect(retire).toHaveBeenCalledWith(expect.objectContaining(about));
  });

  test("is an error, and no smaller size, if any page can't be read or used", async () => {
    const head = xml(HEAD, [[`${HEAD}HEAD`, 100]]);
    const first = xml(LOCK, [[`${LOCK}a`, 1]], "", "t1");
    const last = xml(LOCK, [[`${LOCK}b`, 1]], "t1");
    answers(head, first, last);
    expect(await measure()).toBe(102);
    retire.mockClear();
    for (const bad of [
      400,
      403,
      204,
      "",
      "<html></html>",
      last.slice(0, -10),
      xml(LOCK, [["another/key", 1]], "t1"),
      xml(LOCK, [[`${LOCK}b`, NaN]], "t1"),
    ]) {
      answers(head, first, bad);
      await expect(measure()).rejects.toThrow();
      send.mockReset();
    }
    expect(retire).toHaveBeenCalledTimes(8);
  });

  test("no page is asked for after the time is up", async () => {
    const stop = new AbortController();
    send.mockImplementation(async () => {
      stop.abort();
      return { statusCode: 200, body: Buffer.from(xml(HEAD, [], "", "t1")) };
    });
    await expect(measure(stop.signal)).rejects.toThrow();
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe("the meter", () => {
  test("records, on each day, what the next one costs", async () => {
    const { id, owner } = await makeOldVolume();
    expect(await run(5 * GB)).toEqual([{ id, bytes: 5 * GB }]);
    const [first, ...none] = await records(id);
    expect(none).toEqual([]);
    expect(first).toEqual({
      day: expect.any(Number),
      measured: 5 * GB,
      billed: 5 * GB,
      price: 0.05,
      owner,
    });
    // a day that hasn't begun when it is recorded
    const v = await row(id);
    expect(first.day * DAY_MS).toBeGreaterThan(Number(v.stored_bytes_at));
    expect(first.day * DAY_MS - Number(v.stored_bytes_at)).toBeLessThanOrEqual(
      DAY_MS + 60_000,
    );
    expect(v).toMatchObject({ stored_bytes: `${5 * GB}`, measure_error: null });
    // the next measurement is on that day, in its first half
    const next = Number(v.measure_next_at) - first.day * DAY_MS;
    expect(next).toBeGreaterThanOrEqual(0);
    expect(next).toBeLessThan(DAY_MS / 2);
    expect(await run(NaN)).toEqual([]);

    await nextDay(id);
    await due(id);
    await run(5.5 * GB);
    const [a, b] = await records(id);
    expect(b.day).toBe(first.day);
    expect(a.day).toBe(first.day - 1);
    expect(b).toMatchObject({
      measured: 5.5 * GB,
      billed: billedSize(a, b.day, 5.5 * GB),
    });
  });

  test("a day's record is final: neither a later size nor a new price changes it", async () => {
    const { id } = await makeOldVolume();
    await setPrice("0.08");
    await run(3 * GB);
    const before = await records(id);
    expect(before[0].price).toBe(0.08);
    await setPrice("0.02");
    await due(id);
    await run(9 * GB);
    expect(await records(id)).toEqual(before);
    // (but it is the size that is shown)
    expect((await row(id)).stored_bytes).toBe(`${9 * GB}`);
    await nextDay(id);
    await due(id);
    await run(3 * GB);
    expect((await records(id)).map(({ price }) => price)).toEqual([0.08, 0.02]);
  });

  test("without a price it measures, but records no day, and says so", async () => {
    const { id } = await makeOldVolume();
    for (const value of [undefined, "", "0", "free"]) {
      await setPrice(value);
      expect(await getCloudHomeUsdPerGbMonth()).toBeUndefined();
      await due(id);
      expect(await run(GB)).toEqual([{ id, bytes: GB }]);
    }
    expect((await row(id)).stored_bytes).toBe(`${GB}`);
    expect(await records(id)).toEqual([]);
    const unpriced = { no_price: 1, no_size: 0 };
    expect(await alertUnmeteredCloudVolumes()).toEqual(unpriced);
    expect(alerts()).toEqual(alerts(NO_PRICE_SUBJECT));
    expect(alerts()).toHaveLength(1);
    expect(alerts()[0].body).toContain("no valid price");
    // (once a day, also with one more volume)
    const { id: other } = await makeVolume();
    expect((await alertUnmeteredCloudVolumes()).no_price).toBe(2);
    expect(alerts()).toHaveLength(1);
    await query("DELETE FROM compute_cloud_volumes WHERE id=$1", [other]);
    // a price that comes later counts only from then on
    await setPrice("0.03");
    expect(await alertUnmeteredCloudVolumes()).toEqual(NOTHING);
    await nextDay(id);
    await due(id);
    await run(GB);
    expect((await records(id)).map(({ day, price }) => [day, price])).toEqual([
      [dayOf(Date.now() + 60_000) + 1, 0.03],
    ]);
    // one that is taken away ends the records, and changes none
    await setPrice();
    await nextDay(id);
    await due(id);
    await run(GB);
    expect((await records(id)).map(({ price }) => price)).toEqual([0.03]);
    // without volumes there is nothing to say
    await query("DELETE FROM compute_cloud_volumes");
    expect(await alertUnmeteredCloudVolumes()).toEqual(NOTHING);
  });

  test("only of volumes that were saved, are kept, and belong to this bay", async () => {
    await makeVolume("state='new'");
    await makeVolume("head_generation=NULL");
    await makeVolume(DELETING);
    await makeVolume("owning_bay_id='bay-1'");
    const { id } = await makeVolume("state='error'");
    expect((await run(GB)).map((r) => r.id)).toEqual([id]);
  });

  test("a failure changes no size, records nothing, and is tried again after an hour", async () => {
    const { id } = await makeVolume();
    await run(5 * GB);
    const before = await records(id);
    const { stored_bytes_at } = await row(id);
    for (const [bad, error] of [
      [async () => Promise.reject(new Error("R2 is down")), "R2 is down"],
      [async () => 0, "no objects"],
      [async () => NaN, "no objects"],
      [async () => 1.5, "no objects"],
      [() => new Promise<number>(() => {}), "too long"],
    ] as [() => Promise<number>, string][]) {
      await due(id);
      expect(await run(bad, { measure_ms: 50 })).toEqual([
        { id, error: expect.stringContaining(error) },
      ]);
      const v = await row(id);
      expect(v).toMatchObject({
        stored_bytes: `${5 * GB}`,
        stored_bytes_at,
        measure_error: expect.stringContaining(error),
      });
      const wait = Number(v.measure_next_at) - Date.now();
      expect(wait).toBeGreaterThan(50 * 60_000);
      expect(wait).toBeLessThan(70 * 60_000);
    }
    expect(await records(id)).toEqual(before);
    await due(id);
    await run(5 * GB);
    expect((await row(id)).measure_error).toBeNull();
  });

  test("one that fails, or was deleted meanwhile, doesn't keep the others", async () => {
    const volumes = [
      await makeVolume(),
      await makeVolume(),
      await makeVolume(),
    ];
    const [a, b] = volumes.map(({ id }) => id).sort();
    const results = await runCloudStorageMeter({
      measure: async ({ id }) => {
        if (id === a) throw new Error("refused");
        if (id === b) await setVolume(id, DELETING);
        return GB;
      },
    });
    expect(results.map((r) => "error" in r)).toEqual([true, true, false]);
    expect(await records(b)).toEqual([]);
    expect((await row(b)).stored_bytes).toBeNull();
  });

  test("a pass begins none after its time, and the longest overdue comes first", async () => {
    const [a, b, c] = [
      await makeVolume("measure_next_at=NOW() - interval '1 hour'"),
      await makeVolume("measure_next_at=NOW() - interval '2 hours'"),
      await makeVolume(),
    ];
    const slow = async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
      return GB;
    };
    expect((await run(slow, { budget_ms: 400 })).map((r) => r.id)).toEqual([
      c.id,
      b.id,
    ]);
    expect((await run(slow)).map((r) => r.id)).toEqual([a.id]);
    expect(await run(slow, { budget_ms: 0 })).toEqual([]);
  });

  test("two workers share the volumes", async () => {
    for (let i = 0; i < 6; i++) await makeVolume();
    const slow = async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return GB;
    };
    const both = (await Promise.all([run(slow), run(slow)])).flat();
    expect(new Set(both.map((r) => r.id)).size).toBe(6);
    expect(both).toHaveLength(6);
  });

  test.each([
    ["measures it after all", false, false],
    ["measures it after all, a day later", false, true],
    ["fails", true, false],
  ])(
    "a worker that was taken for dead, and then %s: changes nothing",
    async (_, fails, tomorrow) => {
      const { id } = await makeVolume("pushed_bytes_since_measured=100");
      let before: unknown;
      const late = await run(async () => {
        await due(id);
        expect(await run(2 * GB)).toEqual([{ id, bytes: 2 * GB }]);
        // (a save confirmed since)
        await setVolume(
          id,
          "pushed_bytes_since_measured=pushed_bytes_since_measured + 7",
        );
        if (tomorrow) {
          await nextDay(id);
          await setVolume(id, "measure_next_at=NOW() + interval '1 hour'");
        }
        before = [await row(id), await records(id)];
        if (fails) throw new Error("late");
        return 3 * GB;
      });
      expect(late).toEqual([
        {
          id,
          error: expect.stringContaining(fails ? "late" : "another worker"),
        },
      ]);
      expect([await row(id), await records(id)]).toEqual(before);
      expect(await row(id)).toMatchObject({
        stored_bytes: `${2 * GB}`,
        pushed_bytes_since_measured: "7",
        measure_error: null,
      });
      // (a first measurement in the last hours of a day is also that of the next day)
      const measured = (await records(id)).map((day) => day.measured);
      expect(new Set(measured)).toEqual(new Set([2 * GB]));
    },
  );

  test("a claim that came too late is given back, and nothing is measured", async () => {
    const { id } = await makeVolume();
    const pool = getPool();
    const actual = pool.query.bind(pool) as (...args: any[]) => Promise<any>;
    const spy = jest
      .spyOn(pool, "query")
      .mockImplementation(async (...args: any[]) => {
        const result = await actual(...args);
        if (/AS claim/.test(args[0])) {
          await new Promise((resolve) => setTimeout(resolve, 60));
        }
        return result;
      });
    const measure = jest.fn(async () => GB);
    try {
      expect(await run(measure, { budget_ms: 50 })).toEqual([]);
    } finally {
      spy.mockRestore();
    }
    expect(measure).not.toHaveBeenCalled();
    expect(await row(id)).toMatchObject({
      stored_bytes: null,
      measure_error: null,
    });
    expect(await run(GB)).toEqual([{ id, bytes: GB }]);
  });

  test("what a save adds while it is measured still counts as not measured", async () => {
    const { id } = await makeVolume("pushed_bytes_since_measured=100");
    await run(async () => {
      await setVolume(
        id,
        "pushed_bytes_since_measured=pushed_bytes_since_measured + 7",
      );
      return GB;
    });
    expect((await row(id)).pushed_bytes_since_measured).toBe("7");
  });

  const later = (id: string, hours: number) =>
    setVolume(
      id,
      `first_saved_at=first_saved_at - interval '${hours} hours',
       stored_bytes_at=stored_bytes_at - interval '${hours} hours'`,
    );
  const unmeasured = async () => (await alertUnmeteredCloudVolumes()).no_size;

  test("a volume without a recent size alerts, until it has one", async () => {
    const { id } = await makeVolume();
    await run(GB);
    await later(id, 35);
    expect(await unmeasured()).toBe(0);
    await later(id, 2);
    // nobody to tell: that isn't taken for done
    await query("UPDATE accounts SET groups=NULL WHERE account_id=$1", [ADMIN]);
    await expect(unmeasured()).rejects.toThrow();
    await query("UPDATE accounts SET groups='{admin}' WHERE account_id=$1", [
      ADMIN,
    ]);
    expect(await unmeasured()).toBe(1);
    expect(alerts()).toEqual(alerts(NO_SIZE_SUBJECT));
    expect(alerts()).toHaveLength(1);
    await due(id);
    await run(GB);
    expect(await alertUnmeteredCloudVolumes()).toEqual(NOTHING);
    // (so that the next time counts as a new one)
    expect(await query("SELECT active FROM admin_alert_state")).toEqual([
      { active: false },
    ]);
    await later(id, 37);
    expect(await unmeasured()).toBe(1);
    await setVolume(id, DELETING);
    expect(await unmeasured()).toBe(0);
  });

  test.each([
    ["was never tried: the meter doesn't run", false],
    ["fails each time", true],
  ])(
    "one without any size that %s: alerts 36 hours after its first save, not after it was created",
    async (_, tried) => {
      const { id } = await makeVolume();
      for (const [hours, expected] of [
        [0, 0],
        [35, 0],
        [2, 1],
        [24, 1],
      ]) {
        await later(id, hours);
        if (tried) {
          await due(id);
          await run(async () => Promise.reject(new Error("no")));
        }
        expect(await unmeasured()).toBe(expected);
      }
      expect((await row(id)).measure_error).toBe(tried ? "no" : null);
      await due(id);
      await run(GB);
      expect(await unmeasured()).toBe(0);
    },
  );

  test("volumes that become overdue one after the other: one message a day, whose query lists them", async () => {
    const volumes = [await makeVolume(), await makeVolume()];
    const [a, b] = volumes.map(({ id }) => id);
    expect(await unmeasured()).toBe(0);
    await later(a, 37);
    expect(await unmeasured()).toBe(1);
    await later(b, 37);
    expect(await unmeasured()).toBe(2);
    expect(alerts()).toHaveLength(1);
    const [, sql] = /^    (SELECT[^;]*);$/m.exec(alerts()[0].body)!;
    const listed = async () =>
      (await query(sql)).map(({ id }) => id as string).sort();
    expect(await listed()).toEqual([a, b].sort());
    // one of them has a size again: still the same alert
    await due(a);
    await run(GB);
    await setVolume(b, "stored_bytes_at=NOW() - interval '37 hours'");
    expect(await unmeasured()).toBe(1);
    expect(await listed()).toEqual([b]);
    expect(alerts()).toHaveLength(1);
    // a day later it is repeated
    await query("UPDATE messages SET sent=sent - interval '25 hours'");
    expect(await unmeasured()).toBe(1);
    expect(alerts()).toHaveLength(2);
  });

  test("no price and no size are two alerts", async () => {
    const { id } = await makeVolume();
    await setPrice();
    await alertUnmeteredCloudVolumes();
    await later(id, 37);
    for (let i = 0; i < 2; i++)
      expect(await alertUnmeteredCloudVolumes()).toEqual({
        no_price: 1,
        no_size: 1,
      });
    expect(alerts(NO_PRICE_SUBJECT)).toHaveLength(1);
    expect(alerts(NO_SIZE_SUBJECT)).toHaveLength(1);
  });

  // (needs two connections at once)
  onPostgres(
    "a record that waited for the volume's row until after midnight: its day hasn't begun",
    async () => {
      const { id } = await makeVolume();
      const holder = await getPool().connect();
      let released = 0;
      try {
        await holder.query("BEGIN");
        const metering = run(async () => {
          await holder.query(
            "SELECT 1 FROM compute_cloud_volumes WHERE id=$1 FOR UPDATE",
            [id],
          );
          return GB;
        });
        for (let waits = false; !waits; ) {
          await new Promise((resolve) => setTimeout(resolve, 20));
          const { rows } = await holder.query(
            `SELECT 1 FROM pg_locks WHERE NOT granted
                AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`,
          );
          waits = rows.length > 0;
        }
        released = Number(
          (await holder.query("SELECT clock_timestamp() AS now")).rows[0].now,
        );
        await holder.query("COMMIT");
        await metering;
      } finally {
        holder.release();
      }
      expect(Number((await row(id)).stored_bytes_at)).toBeGreaterThanOrEqual(
        released,
      );
    },
  );
});

describe("the first day of a volume", () => {
  // (only there the database has the time of the test)
  const onPglite =
    process.env.COCALC_TEST_USE_PGLITE === "1" ? test : test.skip;
  const DAY = "2026-11-10";
  const at = (time: string, day = DAY) => new Date(`${day}T${time}Z`);
  const clock = (now: Date) =>
    jest.useFakeTimers({
      now,
      doNotFake: [
        "nextTick",
        "setImmediate",
        "clearImmediate",
        "setTimeout",
        "clearTimeout",
        "setInterval",
        "clearInterval",
        "queueMicrotask",
        "performance",
        "hrtime",
      ],
    });
  afterEach(() => jest.useRealTimers());
  const sizes = async (id: string) =>
    (await records(id)).map(({ day, billed }) => [
      new Date(day * DAY_MS).toISOString().slice(0, 10),
      billed / GB,
    ]);
  const bill = (volume_id: string) =>
    getCloudVolumeStorageBilling({
      volume_id,
      from: at("00:00", "2026-11-01"),
      to: at("00:00", "2026-12-01"),
    });

  onPglite("is billed from its first measurement on", async () => {
    clock(at("10:00"));
    const { id } = await makeVolume();
    await run(GB);
    expect(await sizes(id)).toEqual([[DAY, 1]]);
    expect(Number((await row(id)).charge_from)).toBe(Number(at("10:00")));
    clock(at("15:00"));
    expect(await bill(id)).toMatchObject([
      { from: at("10:00"), to: at("15:00"), billed_bytes: GB },
    ]);
  });

  onPglite("the second day has the size at the end of the first", async () => {
    clock(at("10:00"));
    const { id } = await makeVolume();
    await run(GB);
    const next = Number((await row(id)).measure_next_at);
    expect(next).toBeGreaterThanOrEqual(Number(at("22:00")));
    // (and if that fails, there is time for one more)
    expect(next).toBeLessThan(Number(at("22:45")));
    clock(new Date(next));
    await run(200 * GB);
    expect(await sizes(id)).toEqual([
      [DAY, 1],
      ["2026-11-11", 200],
    ]);
    expect(Number((await row(id)).charge_from)).toBe(Number(at("10:00")));
    expect(Number((await row(id)).measure_next_at)).toBeGreaterThanOrEqual(
      Number(at("00:00", "2026-11-11")),
    );
    clock(at("06:00", "2026-11-11"));
    expect(await bill(id)).toMatchObject([
      { from: at("10:00"), billed_bytes: GB },
      { from: at("00:00", "2026-11-11"), billed_bytes: 200 * GB },
    ]);
  });

  onPglite(
    "deleted before midnight, it doesn't pay for the second day",
    async () => {
      clock(at("22:30"));
      const { id } = await makeVolume();
      // (so late, one measurement is for both)
      await run(5 * GB);
      expect(await sizes(id)).toEqual([
        [DAY, 5],
        ["2026-11-11", 5],
      ]);
      clock(at("23:00"));
      await setVolume(id, DELETING);
      clock(at("12:00", "2026-11-11"));
      expect(await bill(id)).toMatchObject([
        { from: at("22:30"), to: at("23:00"), billed_bytes: 5 * GB },
      ]);
    },
  );

  onPglite(
    "without a price it isn't billed until there is one, and then not for the time before",
    async () => {
      clock(at("10:00"));
      const { id } = await makeVolume();
      await setPrice();
      await run(GB);
      expect((await row(id)).charge_from).toBeNull();
      await setPrice("0.05");
      clock(at("13:00", "2026-11-11"));
      await due(id);
      await run(GB);
      expect(await sizes(id)).toEqual([["2026-11-11", 1]]);
      clock(at("14:00", "2026-11-11"));
      expect(await bill(id)).toMatchObject([
        { from: at("13:00", "2026-11-11"), to: at("14:00", "2026-11-11") },
      ]);
    },
  );
});

describe("what is billed", () => {
  const T = (text: string) => new Date(`2026-${text}Z`);
  async function record(id: string, day: string, billed: number, price = 0.05) {
    await query(
      `INSERT INTO compute_cloud_volume_storage_days
         (volume_id, day, owner_account_id, measured_bytes, measured_at,
          billed_bytes, usd_per_gb_month)
       VALUES ($1, $2, $1, 1, NOW(), $3, $4)`,
      [id, `2026-${day}`, billed, price],
    );
  }
  const bill = (volume_id: string, from = "11-01T00:00", to = "12-01T00:00") =>
    getCloudVolumeStorageBilling({ volume_id, from: T(from), to: T(to) });
  const segment = (
    from: string,
    to: string,
    bytes: number,
    price = "0.05",
  ) => ({
    from: T(from),
    to: T(to),
    billed_bytes: bytes,
    usd_per_gb_month: Number(price).toFixed(10),
    usd_per_hour: cloudHomeUsdPerHour(bytes, price),
  });
  const CHARGED = "charge_from='2026-01-01'";

  test("the size and price of each day, in as few pieces as possible", async () => {
    const { id } = await makeVolume(CHARGED);
    await record(id, "11-10", 5 * GB);
    await record(id, "11-11", 5 * GB);
    await record(id, "11-12", 6 * GB);
    await record(id, "11-13", 6 * GB, 0.07);
    // (the 14th has none: it wasn't measured on the 13th)
    await record(id, "11-15", 6 * GB, 0.07);
    await record(id, "11-16", 6 * GB, 0.07);
    expect(await bill(id)).toEqual([
      segment("11-10T00:00", "11-12T00:00", 5 * GB),
      segment("11-12T00:00", "11-13T00:00", 6 * GB),
      segment("11-13T00:00", "11-14T00:00", 6 * GB, "0.07"),
      segment("11-15T00:00", "11-17T00:00", 6 * GB, "0.07"),
    ]);
    // the parts of an interval add up to it
    expect(await bill(id, "11-11T06:00", "11-12T12:00")).toEqual([
      segment("11-11T06:00", "11-12T00:00", 5 * GB),
      segment("11-12T00:00", "11-12T12:00", 6 * GB),
    ]);
    expect(await bill(id, "11-12T00:00", "11-12T00:00")).toEqual([]);
    await expect(bill(id, "11-12T00:00", "11-11T00:00")).rejects.toThrow(
      "invalid interval",
    );
    await expect(bill(randomUUID())).rejects.toThrow("no such");
  });

  test("nothing before charge_from, nor without one", async () => {
    const { id } = await makeVolume();
    await record(id, "11-10", GB);
    await record(id, "11-11", GB);
    expect(await bill(id)).toEqual([]);
    await setVolume(id, "charge_from='2026-11-11 08:00'");
    expect(await bill(id)).toEqual([segment("11-11T08:00", "11-12T00:00", GB)]);
  });

  test("nothing after the deletion of the volume or its VM; a stopped VM is billed", async () => {
    const all = segment("11-10T00:00", "11-12T00:00", GB);
    const half = segment("11-10T00:00", "11-10T12:00", GB);
    const at = "'2026-11-10 12:00'";
    for (const [volume, vm, expected] of [
      ["", "", [all]],
      [`delete_requested_at=${at}`, "", [half]],
      ["", `deleted_at=${at}`, [half]],
      [`detached_at=${at}, vm_id=NULL`, "", [half]],
      // it isn't known until when there was a VM
      ["vm_id=NULL", "", []],
    ] as [string, string, unknown[]][]) {
      const { id, vm: vm_id } = await makeVolume(CHARGED);
      await record(id, "11-10", GB);
      await record(id, "11-11", GB);
      if (volume) await setVolume(id, volume);
      if (vm) await query(`UPDATE compute_vms SET ${vm} WHERE id=$1`, [vm_id]);
      expect(await bill(id)).toEqual(expected);
    }
  });

  test("nothing of the time to come", async () => {
    const { id } = await makeOldVolume();
    await run(GB);
    const [{ day }] = await records(id);
    const now = Date.now();
    const ask = () =>
      getCloudVolumeStorageBilling({
        volume_id: id,
        from: new Date(now - 9 * DAY_MS),
        to: new Date(now + 9 * DAY_MS),
      });
    expect(dayOf(now)).toBeLessThan(day);
    expect(await ask()).toEqual([]);
    await nextDay(id);
    const [today] = await ask();
    expect(Number(today.from)).toBe((day - 1) * DAY_MS);
    expect(Math.abs(Number(today.to) - Date.now())).toBeLessThan(60_000);
  });
});
