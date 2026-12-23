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
  METER_ALERT_SUBJECT,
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
const alerts = () =>
  testMessages.filter(({ subject }) => subject.includes(METER_ALERT_SUBJECT));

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
        head_generation, created_at, updated_at)
     VALUES ($1, $2, $3, 'bay-0', 'home', 'b', 'ready', 1, NOW(), NOW())`,
    [id, vm, owner],
  );
  if (set) await setVolume(id, set);
  return { id, vm, owner };
}

const records = async (id: string) =>
  (
    await query(
      `SELECT *, day - DATE '1970-01-01' AS day FROM compute_cloud_volume_storage_days
        WHERE volume_id=$1 ORDER BY 2`,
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
    const { id, owner } = await makeVolume();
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
    const { id } = await makeVolume();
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
    const { id } = await makeVolume();
    for (const value of [undefined, "", "0", "free"]) {
      await setPrice(value);
      expect(await getCloudHomeUsdPerGbMonth()).toBeUndefined();
      await due(id);
      expect(await run(GB)).toEqual([{ id, bytes: GB }]);
    }
    expect((await row(id)).stored_bytes).toBe(`${GB}`);
    expect(await records(id)).toEqual([]);
    expect(await alertUnmeteredCloudVolumes()).toBe(1);
    expect(alerts()).toHaveLength(1);
    expect(alerts()[0].body).toContain("no valid price");
    // a price that comes later counts only from then on
    await setPrice("0.03");
    expect(await alertUnmeteredCloudVolumes()).toBe(0);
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
    expect(await alertUnmeteredCloudVolumes()).toBe(0);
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

  test("two workers share the volumes; of one that both measured, the first counts", async () => {
    for (let i = 0; i < 6; i++) await makeVolume();
    const slow = async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return GB;
    };
    const both = (await Promise.all([run(slow), run(slow)])).flat();
    expect(new Set(both.map((r) => r.id)).size).toBe(6);
    expect(both).toHaveLength(6);

    // one that was taken for dead
    const { id } = await makeVolume();
    const late = await run(async () => {
      await due(id);
      await run(2 * GB);
      return 3 * GB;
    });
    expect(late).toEqual([{ id, bytes: 3 * GB }]);
    expect(await records(id)).toMatchObject([{ measured: 2 * GB }]);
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

  test("a volume without a recent size alerts, until it has one", async () => {
    const { id } = await makeVolume();
    // never tried: it may just have had its first save
    await setVolume(id, "created_at=NOW() - interval '9 days'");
    expect(await alertUnmeteredCloudVolumes()).toBe(0);
    const fails = async () => Promise.reject(new Error("no"));
    await run(fails);
    // nobody to tell: that isn't taken for done
    await query("UPDATE accounts SET groups=NULL WHERE account_id=$1", [ADMIN]);
    await expect(alertUnmeteredCloudVolumes()).rejects.toThrow();
    await query("UPDATE accounts SET groups='{admin}' WHERE account_id=$1", [
      ADMIN,
    ]);
    expect(await alertUnmeteredCloudVolumes()).toBe(1);
    expect(alerts()).toHaveLength(1);
    expect(alerts()[0].body).toContain(id);
    // (once a day)
    await alertUnmeteredCloudVolumes();
    expect(alerts()).toHaveLength(1);
    await due(id);
    await run(GB);
    expect(await alertUnmeteredCloudVolumes()).toBe(0);
    // (so that the next time counts as a new one)
    expect(await query("SELECT active FROM admin_alert_state")).toEqual([
      { active: false },
    ]);
    // also if nothing runs the meter
    await setVolume(id, "stored_bytes_at=NOW() - interval '35 hours'");
    expect(await alertUnmeteredCloudVolumes()).toBe(0);
    await setVolume(id, "stored_bytes_at=NOW() - interval '37 hours'");
    expect(await alertUnmeteredCloudVolumes()).toBe(1);
    await setVolume(id, DELETING);
    expect(await alertUnmeteredCloudVolumes()).toBe(0);
  });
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

  test("nothing of the time to come, and not the day of the first measurement", async () => {
    const { id } = await makeVolume(CHARGED);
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
