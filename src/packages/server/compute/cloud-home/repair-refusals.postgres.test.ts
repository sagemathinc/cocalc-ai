/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The bounded audit of refused cloud /home repair calls, on real PostgreSQL
// with the real tables: one full row per (actor, code) per minute, the rest
// counted into a summary, counters that survive a restart, a capped
// distinct-target count, and one probing alert per non-admin per day.

import { randomUUID } from "node:crypto";
import { Client, Pool } from "pg";
import { managedPostgresTestDatabase } from "../../test/real-postgres";

const database = managedPostgresTestDatabase("cloud_home_repair_refusals_test");
const describePostgres = database ? describe : describe.skip;
const schema = `repair_refusals_${randomUUID().replaceAll("-", "")}`;
const options = `-c search_path=${schema} -c statement_timeout=15000`;
let pool: Pool;

jest.mock("@cocalc/database/pool", () => ({
  __esModule: true,
  default: () => pool,
  getClient: () => new Client({ database, options }),
}));
jest.mock("@cocalc/backend/logger", () => {
  const logger = () => ({
    info: () => {},
    warn: () => {},
    debug: () => {},
    error: () => {},
    silly: () => {},
  });
  return { __esModule: true, default: logger, getLogger: logger };
});
const admins = new Set<string>();
jest.mock("@cocalc/server/accounts/is-admin", () => ({
  __esModule: true,
  default: async (account_id: string) => admins.has(account_id),
}));
const alerts: any[] = [];
jest.mock("@cocalc/server/messages/admin-alert", () => ({
  __esModule: true,
  default: jest.fn(async (opts: any) => {
    alerts.push(opts);
    return alerts.length;
  }),
}));

import { SCHEMA } from "@cocalc/util/schema";
import { syncSchema } from "@cocalc/database/postgres/schema";

const TABLES = [
  "central_log",
  "compute_cloud_volume_repair_refusal_counters",
  "compute_cloud_volume_repair_probe_counters",
];

/** the module as a freshly started hub has it (no state carried over) */
function freshModule(): typeof import("./repair-refusals") {
  let mod: any;
  jest.isolateModules(() => {
    mod = require("./repair-refusals");
  });
  return mod;
}

describePostgres("bounded audit of refused cloud /home repair calls", () => {
  beforeAll(async () => {
    const admin = new Pool({ database });
    try {
      await admin.query(`CREATE SCHEMA ${schema}`);
    } finally {
      await admin.end();
    }
    pool = new Pool({ database, max: 4, options });
    await syncSchema(
      Object.fromEntries(TABLES.map((name) => [name, SCHEMA[name]])) as any,
    );
  }, 60_000);

  afterAll(async () => {
    await pool?.query(`DROP SCHEMA ${schema} CASCADE`);
    await pool?.end();
  });

  beforeEach(async () => {
    alerts.length = 0;
    admins.clear();
    for (const table of TABLES) await pool.query(`DELETE FROM ${table}`);
  });

  const target = (i: number) => ({
    bay_id: "bay-0",
    volume_id: `00000000-0000-4000-8000-${`${i}`.padStart(12, "0")}`,
  });
  const refuse = (
    mod: ReturnType<typeof freshModule>,
    actor: string,
    code: string,
    t = target(0),
  ) =>
    mod.recordRepairRefusal({
      account_id: actor,
      code,
      target: t,
      full: { actor_account_id: actor, code, ...t },
    });
  const rows = async (event: string) =>
    (
      await pool.query(
        "SELECT value FROM central_log WHERE event=$1 ORDER BY time",
        [event],
      )
    ).rows.map((r) => r.value);
  /** the window ended (as if a minute passed) */
  const rollWindow = () =>
    pool.query(
      "UPDATE compute_cloud_volume_repair_refusal_counters SET window_start = window_start - interval '2 minutes'",
    );

  test("N refusals in a window: one full row, then one summary with N-1 and the distinct targets", async () => {
    const mod = freshModule();
    const actor = randomUUID();
    for (let i = 0; i < 7; i++) {
      await refuse(mod, actor, "not-admin", target(i % 3));
    }
    expect(await rows("cloud_home_repair_refused")).toHaveLength(1);
    expect(await rows("cloud_home_repair_refused_summary")).toEqual([]);
    await rollWindow();
    // the next refusal for the key writes the summary, then its own row
    await refuse(mod, actor, "not-admin", target(9));
    const [summary] = await rows("cloud_home_repair_refused_summary");
    expect(summary).toMatchObject({
      actor_account_id: actor,
      code: "not-admin",
      suppressed_count: 6,
      distinct_targets_capped: 3,
    });
    expect(summary.samples).toHaveLength(3);
    expect(await rows("cloud_home_repair_refused")).toHaveLength(2);
  });

  test("a different code is its own key, written in full", async () => {
    const mod = freshModule();
    const actor = randomUUID();
    await refuse(mod, actor, "not-admin");
    await refuse(mod, actor, "bad-address");
    await refuse(mod, actor, "not-admin");
    expect(
      (await rows("cloud_home_repair_refused")).map((r) => r.code),
    ).toEqual(["not-admin", "bad-address"]);
  });

  test("a restart inside the window loses no count: the sweep writes the summary", async () => {
    const actor = randomUUID();
    let mod = freshModule();
    for (let i = 0; i < 4; i++) await refuse(mod, actor, "not-admin");
    // (a new hub process)
    mod = freshModule();
    await refuse(mod, actor, "not-admin");
    await rollWindow();
    expect(await mod.flushRepairRefusalSummaries()).toBe(1);
    expect(await rows("cloud_home_repair_refused_summary")).toEqual([
      expect.objectContaining({ suppressed_count: 4 }),
    ]);
    // and nothing twice
    expect(await mod.flushRepairRefusalSummaries()).toBe(0);
  });

  test("12 distinct targets with a restart after the 5th: 10 samples, overflow, 'more than 10' in the summary and the alert", async () => {
    const actor = randomUUID();
    let mod = freshModule();
    for (let i = 0; i < 12; i++) {
      if (i === 5) mod = freshModule();
      await refuse(mod, actor, "not-admin", target(i));
    }
    const { rows: counter } = await pool.query(
      "SELECT suppressed_count, jsonb_array_length(samples) AS n, overflow FROM compute_cloud_volume_repair_refusal_counters WHERE actor_key=$1",
      [actor],
    );
    expect(counter).toEqual([{ suppressed_count: 11, n: 10, overflow: true }]);
    await rollWindow();
    await mod.flushRepairRefusalSummaries();
    const [summary] = await rows("cloud_home_repair_refused_summary");
    expect(summary.distinct_targets_capped).toBe("more than 10");
    expect(summary.suppressed_count).toBe(11);
    // the probing alert for this hour carries the same capped value
    for (let i = 12; i < 51; i++) {
      await refuse(mod, actor, "not-admin", target(i));
    }
    expect(alerts).toHaveLength(1);
    expect(alerts[0].body).toContain("distinct targets: more than 10");
    expect(alerts[0].body).not.toMatch(/distinct targets: \d{2,}/);
  });

  test("10 distinct targets and repeats: exactly 10, no overflow", async () => {
    const mod = freshModule();
    const actor = randomUUID();
    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < 10; i++) {
        await refuse(mod, actor, "not-admin", target(i));
      }
    }
    await rollWindow();
    await mod.flushRepairRefusalSummaries();
    const [summary] = await rows("cloud_home_repair_refused_summary");
    expect(summary).toMatchObject({
      suppressed_count: 29,
      distinct_targets_capped: 10,
    });
  });

  test("probing: more than 50 refusals in an hour by a non-admin raise one alert a day; an admin's never do", async () => {
    const mod = freshModule();
    const probe = randomUUID();
    for (let i = 0; i < 50; i++) await refuse(mod, probe, "not-admin");
    expect(alerts).toEqual([]);
    await refuse(mod, probe, "not-admin");
    expect(alerts).toHaveLength(1);
    expect(alerts[0].subject).toMatch(
      new RegExp(`^repair RPC probing: ${probe}, \\d{4}-\\d{2}-\\d{2}$`),
    );
    expect(alerts[0].dedupBySubject).toBe(true);
    expect(alerts[0].body).toContain("made 51 refused");
    // more refusals that day: no second alert
    for (let i = 0; i < 20; i++) await refuse(mod, probe, "bad-address");
    expect(alerts).toHaveLength(1);
    // an admin's refusals never raise it
    const admin = randomUUID();
    admins.add(admin);
    for (let i = 0; i < 60; i++) await refuse(mod, admin, "not-owned-here");
    expect(alerts).toHaveLength(1);
  });
});
