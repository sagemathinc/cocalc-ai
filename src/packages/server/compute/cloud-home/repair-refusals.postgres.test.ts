/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The bounded audit of refused cloud /home repair calls, on real PostgreSQL
// with the real tables: one full row per (actor, code) per minute, the rest
// counted into a summary written in the same transaction as the counter
// change, one write at a time per actor, a capped distinct-target count,
// one probing alert per non-admin per day, and retention.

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
const mockLost: any[] = [];
const mockExpired: any[] = [];
const mockUnknown: any[] = [];
const mockUnknownMessages: string[] = [];
jest.mock("@cocalc/backend/logger", () => {
  const logger = () => ({
    info: () => {},
    warn: () => {},
    debug: () => {},
    error: (message: string, data: any) => {
      if (message.includes("lost")) mockLost.push(data);
      if (message.includes("expired")) mockExpired.push(data);
      if (message.includes("outcome unknown")) {
        mockUnknown.push(data);
        mockUnknownMessages.push(message);
      }
    },
    silly: () => {},
  });
  return { __esModule: true, default: logger, getLogger: logger };
});
const admins = new Set<string>();
let roleLookupFails = false;
jest.mock("@cocalc/server/accounts/is-admin", () => ({
  __esModule: true,
  default: async (account_id: string) => {
    if (roleLookupFails) throw new Error("home bay unreachable");
    return admins.has(account_id);
  },
}));
// adminAlert as the real one behaves: the message stored on the caller's
// client (send.ts with `client`), a SELECT-then-INSERT subject dedup
let sendFails = false;
let beforeInsert: (() => Promise<void>) | undefined;
jest.mock("@cocalc/server/messages/admin-alert", () => ({
  __esModule: true,
  default: jest.fn(async (opts: any) => {
    if (sendFails) throw new Error("database unavailable");
    const db = opts.client ?? pool;
    const subject = `Admin Alert - ${opts.subject}`;
    const { rows } = await db.query(
      "SELECT id FROM messages WHERE subject=$1 LIMIT 1",
      [subject],
    );
    if (rows[0]) return rows[0].id;
    await beforeInsert?.();
    const inserted = await db.query(
      "INSERT INTO messages(subject, body, sent) VALUES ($1, $2, NOW()) RETURNING id",
      [subject, `${opts.body}`],
    );
    return inserted.rows[0].id;
  }),
}));
const afterCommitted = jest.fn(async () => {});
jest.mock("@cocalc/server/messages/send", () => ({
  __esModule: true,
  afterMessageCommitted: (id: number) => afterCommitted(id),
}));

import { SCHEMA } from "@cocalc/util/schema";
import { syncSchema } from "@cocalc/database/postgres/schema";

const TABLES = [
  "central_log",
  "compute_cloud_volume_repair_refusal_counters",
  "compute_cloud_volume_repair_probe_counters",
  "compute_cloud_volume_repair_probe_alerts",
  "compute_cloud_volume_repair_refusal_receipts",
];

const modules: Array<typeof import("./repair-refusals")> = [];

/** the module as a freshly started hub process has it */
function freshModule(): typeof import("./repair-refusals") {
  let mod: any;
  jest.isolateModules(() => {
    mod = require("./repair-refusals");
  });
  modules.push(mod);
  return mod;
}

// (some tests wait for short real windows)
jest.setTimeout(20_000);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describePostgres("bounded audit of refused cloud /home repair calls", () => {
  beforeAll(async () => {
    const admin = new Pool({ database });
    try {
      await admin.query(`CREATE SCHEMA ${schema}`);
    } finally {
      await admin.end();
    }
    // (the pg default: 10 connections, as a hub's pool)
    pool = new Pool({ database, max: 10, options });
    await syncSchema(
      Object.fromEntries(TABLES.map((name) => [name, SCHEMA[name]])) as any,
    );
    await pool.query(
      "CREATE TABLE messages(id serial PRIMARY KEY, subject text, body text, sent timestamp)",
    );
  }, 60_000);

  afterEach(() => {
    // (no retry of one test's batches runs into the next test)
    for (const mod of modules.splice(0)) mod.__test__.stopRetries();
  });

  afterAll(async () => {
    await pool?.query(`DROP SCHEMA ${schema} CASCADE`);
    await pool?.end();
  });

  beforeEach(async () => {
    admins.clear();
    mockLost.length = 0;
    mockExpired.length = 0;
    mockUnknown.length = 0;
    mockUnknownMessages.length = 0;
    roleLookupFails = false;
    sendFails = false;
    beforeInsert = undefined;
    afterCommitted.mockClear();
    for (const table of [...TABLES, "messages"]) {
      await pool.query(`DELETE FROM ${table}`);
    }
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
  const counter = async (actor: string, code: string) =>
    (
      await pool.query(
        "SELECT suppressed_count, jsonb_array_length(samples) AS n, overflow FROM compute_cloud_volume_repair_refusal_counters WHERE actor_key=$1 AND code=$2",
        [actor, code],
      )
    ).rows[0];
  /** the window ended (as if a minute passed) */
  const rollWindow = () =>
    pool.query(
      "UPDATE compute_cloud_volume_repair_refusal_counters SET window_start = window_start - interval '2 minutes'",
    );
  const failEvent = (event: string) =>
    pool.query(
      `ALTER TABLE central_log ADD CONSTRAINT no_event CHECK (event <> '${event}') NOT VALID`,
    );
  const unfail = () =>
    pool.query("ALTER TABLE central_log DROP CONSTRAINT no_event");
  const messages = async () =>
    (await pool.query("SELECT id, subject, body FROM messages ORDER BY id"))
      .rows;

  const probe = async (mod: ReturnType<typeof freshModule>, actor: string) => {
    for (let i = 0; i < 51; i++) await refuse(mod, actor, "not-admin");
    await mod.deliverProbingAlerts();
  };
  const claims = async () =>
    (
      await pool.query(
        "SELECT state, last_error FROM compute_cloud_volume_repair_probe_alerts",
      )
    ).rows;

  test("N refusals in a window: one full row, then one summary with N-1 and the distinct targets", async () => {
    const mod = freshModule();
    const actor = randomUUID();
    for (let i = 0; i < 7; i++) {
      await refuse(mod, actor, "not-admin", target(i % 3));
    }
    expect(await rows("cloud_home_repair_refused")).toHaveLength(1);
    expect(await rows("cloud_home_repair_refused_summary")).toEqual([]);
    await rollWindow();
    await refuse(mod, actor, "not-admin", target(9));
    const [summary] = await rows("cloud_home_repair_refused_summary");
    expect(summary).toMatchObject({
      actor_account_id: actor,
      code: "not-admin",
      suppressed_count: 6,
      distinct_targets_capped: 3,
    });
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

  test("a restart inside the window loses no count: the sweep writes the summary, once", async () => {
    const actor = randomUUID();
    let mod = freshModule();
    for (let i = 0; i < 4; i++) await refuse(mod, actor, "not-admin");
    mod = freshModule();
    await refuse(mod, actor, "not-admin");
    await rollWindow();
    expect(await mod.flushRepairRefusalSummaries()).toBe(1);
    expect(await rows("cloud_home_repair_refused_summary")).toEqual([
      expect.objectContaining({ suppressed_count: 4 }),
    ]);
    expect(await mod.flushRepairRefusalSummaries()).toBe(0);
  });

  test("a failed summary write at the next refusal changes nothing; the count stays and is summarized once later", async () => {
    const mod = freshModule();
    const actor = randomUUID();
    for (let i = 0; i < 4; i++) await refuse(mod, actor, "not-admin");
    await rollWindow();
    await failEvent("cloud_home_repair_refused_summary");
    const started = Date.now();
    try {
      await refuse(mod, actor, "not-admin", target(5));
    } finally {
      await unfail();
    }
    // (the refusal returned within the bound, though its write failed)
    expect(Date.now() - started).toBeLessThan(mod.REFUSAL_AUDIT_WAIT_MS);
    // (rolled back: the counter as it was, no summary, no new full row)
    expect(await counter(actor, "not-admin")).toMatchObject({
      suppressed_count: 3,
    });
    expect(await rows("cloud_home_repair_refused_summary")).toEqual([]);
    expect(await rows("cloud_home_repair_refused")).toHaveLength(1);
    // the sweep: the owed summary once, and the carried refusal opens a
    // new window (written in full)
    await mod.flushRepairRefusalSummaries();
    await mod.flushRepairRefusalSummaries();
    expect(await rows("cloud_home_repair_refused_summary")).toEqual([
      expect.objectContaining({ suppressed_count: 3 }),
    ]);
    const full = await rows("cloud_home_repair_refused");
    expect(full).toHaveLength(2);
    // (the retried write says so)
    expect(full[0].flush_retried).toBeUndefined();
    expect(full[1]).toMatchObject({ flush_retried: true, ...target(5) });
  });

  test("a failed write of a batch inside a window: the counts appear in the next committed write, marked flush_retried", async () => {
    const mod = freshModule();
    const actor = randomUUID();
    await refuse(mod, actor, "not-admin");
    // (the counting transaction fails: a constraint the counter UPDATE breaks)
    await pool.query(
      "ALTER TABLE compute_cloud_volume_repair_refusal_counters ADD CONSTRAINT no_count CHECK (suppressed_count < 1) NOT VALID",
    );
    try {
      await Promise.all([
        refuse(mod, actor, "not-admin", target(1)),
        refuse(mod, actor, "not-admin", target(2)),
      ]);
    } finally {
      await pool.query(
        "ALTER TABLE compute_cloud_volume_repair_refusal_counters DROP CONSTRAINT no_count",
      );
    }
    expect(await counter(actor, "not-admin")).toMatchObject({
      suppressed_count: 0,
    });
    // the next refusal: the failed batch first (same id), then its own
    await refuse(mod, actor, "not-admin", target(3));
    // (samples: the first refusal's target and the three later ones)
    expect(await counter(actor, "not-admin")).toMatchObject({
      suppressed_count: 3,
      n: 4,
    });
    await rollWindow();
    await mod.flushRepairRefusalSummaries();
    expect(await rows("cloud_home_repair_refused_summary")).toEqual([
      expect.objectContaining({ suppressed_count: 3, flush_retried: true }),
    ]);
  });

  test("a COMMIT that committed but whose answer was lost: the retry finds its receipt, nothing counted twice", async () => {
    const mod = freshModule();
    const actor = randomUUID();
    await refuse(mod, actor, "not-admin");
    const connect = pool.connect.bind(pool);
    let lose = 1;
    const spy = jest.spyOn(pool, "connect").mockImplementation(((
      ...args: any[]
    ) => {
      if (args.length) return (connect as any)(...args);
      return (async () => {
        const client: any = await connect();
        const query = client.query.bind(client);
        client.query = async (...q: any[]) => {
          const result = await query(...q);
          if (q[0] === "COMMIT" && lose > 0) {
            lose -= 1;
            throw new Error("connection reset after COMMIT");
          }
          return result;
        };
        client.release = (
          (release) =>
          (...r: any[]) => {
            client.query = query;
            return release(...r);
          }
        )(client.release.bind(client));
        return client;
      })();
    }) as any);
    try {
      await refuse(mod, actor, "not-admin", target(1));
    } finally {
      spy.mockRestore();
    }
    // (it committed)
    expect(await counter(actor, "not-admin")).toMatchObject({
      suppressed_count: 1,
    });
    // the retry, then a new refusal
    await refuse(mod, actor, "not-admin", target(2));
    await mod.flushRepairRefusalSummaries();
    expect(await counter(actor, "not-admin")).toMatchObject({
      suppressed_count: 2,
    });
    const { rows: hour } = await pool.query(
      "SELECT refusals FROM compute_cloud_volume_repair_probe_counters WHERE actor_key=$1",
      [actor],
    );
    expect(hour).toEqual([{ refusals: 3 }]);
    const { rows: receipts } = await pool.query(
      "SELECT count(*)::int AS n FROM compute_cloud_volume_repair_refusal_receipts WHERE actor_key=$1",
      [actor],
    );
    expect(receipts).toEqual([{ n: 3 }]);
  });

  /** COMMITs whose answer is lost (they did commit): by their number */
  const loseCommitAnswers = (which: number[]) => {
    const connect = pool.connect.bind(pool);
    let commits = 0;
    return jest.spyOn(pool, "connect").mockImplementation(((...args: any[]) => {
      if (args.length) return (connect as any)(...args);
      return (async () => {
        const client: any = await connect();
        const query = client.query.bind(client);
        client.query = async (...q: any[]) => {
          const result = await query(...q);
          if (q[0] === "COMMIT") {
            commits += 1;
            if (which.includes(commits)) {
              throw new Error("connection reset after COMMIT");
            }
          }
          return result;
        };
        client.release = (
          (release) =>
          (...r: any[]) => {
            client.query = query;
            return release(...r);
          }
        )(client.release.bind(client));
        return client;
      })();
    }) as any);
  };
  const unknownRows = async () =>
    (
      await pool.query(
        "SELECT id, value FROM central_log WHERE event='cloud_home_repair_refused_unknown'",
      )
    ).rows;

  test("a lost COMMIT answer, then a retry past the horizon (database time) after its receipt was pruned: not written again; ONE durable unknown row listing each code", async () => {
    const mod = freshModule();
    mod.__test__.stopRetries();
    mod.__test__.setUncertainHorizonMs(300);
    const actor = randomUUID();
    // the first batch (one refusal) commits; the second (two codes, which
    // arrived while the first was being written) commits, its answer lost
    const spy = loseCommitAnswers([2]);
    try {
      await Promise.all([
        refuse(mod, actor, "not-admin"),
        refuse(mod, actor, "not-admin", target(1)),
        refuse(mod, actor, "bad-address", target(2)),
      ]);
    } finally {
      spy.mockRestore();
    }
    const full = async () =>
      (await rows("cloud_home_repair_refused")).map((r) => r.code).sort();
    expect(await full()).toEqual(["bad-address", "not-admin"]);
    const counts = async () => ({
      notAdmin: (await counter(actor, "not-admin")).suppressed_count,
      badAddress: (await counter(actor, "bad-address")).suppressed_count,
      probe: (
        await pool.query(
          "SELECT SUM(refusals)::int AS n FROM compute_cloud_volume_repair_probe_counters WHERE actor_key=$1",
          [actor],
        )
      ).rows[0].n,
    });
    const before = await counts();
    expect(before).toEqual({ notAdmin: 1, badAddress: 0, probe: 3 });
    // past the horizon; the receipts are pruned
    await sleep(400);
    await pool.query(
      "DELETE FROM compute_cloud_volume_repair_refusal_receipts WHERE actor_key=$1",
      [actor],
    );
    await mod.flushRepairRefusalSummaries();
    expect(await full()).toEqual(["bad-address", "not-admin"]);
    expect(await counts()).toEqual(before);
    const unknown = await unknownRows();
    expect(unknown).toHaveLength(1);
    expect(unknown[0].value).toMatchObject({
      actor_account_id: actor,
      attempts: 1,
      reason: "receipt horizon passed",
      batch_id: unknown[0].id,
    });
    expect(
      [...unknown[0].value.codes].sort((x: any, y: any) =>
        x.code.localeCompare(y.code),
      ),
    ).toEqual([
      expect.objectContaining({
        code: "bad-address",
        count: 1,
        distinct_targets_capped: 1,
      }),
      expect.objectContaining({
        code: "not-admin",
        count: 1,
        distinct_targets_capped: 1,
      }),
    ]);
    expect(JSON.stringify(unknown)).not.toMatch(/bay-0/);
    // a second retry writes nothing
    await mod.flushRepairRefusalSummaries();
    expect(await unknownRows()).toHaveLength(1);
    expect(await full()).toEqual(["bad-address", "not-admin"]);
    // (and nothing more at exit)
    const lines: string[] = [];
    mod.logLostOnExit((line) => lines.push(line));
    expect(lines).toEqual([]);
  });

  test("an unknown batch whose row is still being written stays visible: an exit then logs it with its unknown payload", async () => {
    const mod = freshModule();
    mod.__test__.stopRetries();
    mod.__test__.setUncertainHorizonMs(300);
    const actor = randomUUID();
    const spy = loseCommitAnswers([1]);
    try {
      await refuse(mod, actor, "not-admin");
    } finally {
      spy.mockRestore();
    }
    await sleep(400);
    await pool.query(
      "DELETE FROM compute_cloud_volume_repair_refusal_receipts WHERE actor_key=$1",
      [actor],
    );
    // (central_log locked: the unknown row's INSERT waits)
    const locker = await pool.connect();
    let run: Promise<unknown> | undefined;
    try {
      await locker.query("BEGIN");
      await locker.query("LOCK TABLE central_log IN ACCESS EXCLUSIVE MODE");
      run = mod.flushRepairRefusalSummaries();
      await sleep(300);
      const lines: string[] = [];
      mod.logLostOnExit((line) => lines.push(line));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(/outcome unknown \(write unconfirmed\)/);
      const entry = JSON.parse(lines[0].slice(lines[0].indexOf("{")));
      expect(entry).toMatchObject({
        actor_account_id: actor,
        reason: "receipt horizon passed",
        codes: [expect.objectContaining({ code: "not-admin", count: 1 })],
      });
      // (once)
      mod.logLostOnExit((line) => lines.push(line));
      expect(lines).toHaveLength(1);
    } finally {
      await locker.query("COMMIT");
      locker.release();
    }
    await run;
    expect(await unknownRows()).toHaveLength(1);
  });

  test("the unknown row is idempotent (its id is the batch id); if it can't be written, a log line with the same codes", async () => {
    const mod = freshModule();
    mod.__test__.stopRetries();
    mod.__test__.setUncertainHorizonMs(300);
    const actor = randomUUID();
    const spy = loseCommitAnswers([1]);
    try {
      await refuse(mod, actor, "not-admin");
    } finally {
      spy.mockRestore();
    }
    await sleep(400);
    await pool.query(
      "DELETE FROM compute_cloud_volume_repair_refusal_receipts WHERE actor_key=$1",
      [actor],
    );
    await failEvent("cloud_home_repair_refused_unknown");
    try {
      await mod.flushRepairRefusalSummaries();
    } finally {
      await unfail();
    }
    expect(await unknownRows()).toEqual([]);
    expect(mockUnknown).toEqual([
      expect.objectContaining({
        actor_account_id: actor,
        reason: "receipt horizon passed",
        codes: [expect.objectContaining({ code: "not-admin", count: 1 })],
      }),
    ]);
    // (ids and counts only: no raw error)
    expect(mockUnknown[0].err).toBeUndefined();
    expect(mockUnknownMessages).toEqual([
      "cloud /home repair refusals: outcome unknown (write unconfirmed)",
    ]);
  });

  test("a retry within the horizon whose receipt is missing is written (it never committed)", async () => {
    const mod = freshModule();
    mod.__test__.stopRetries();
    const actor = randomUUID();
    await failEvent("cloud_home_repair_refused");
    try {
      await refuse(mod, actor, "not-admin");
    } finally {
      await unfail();
    }
    await mod.flushRepairRefusalSummaries();
    expect(await rows("cloud_home_repair_refused")).toHaveLength(1);
    expect(mockUnknown).toEqual([]);
  });

  test("shutdown: pending batches are written, within the bound", async () => {
    const mod = freshModule();
    const actor = randomUUID();
    await refuse(mod, actor, "not-admin");
    // (a batch left pending by a failed write)
    await failEvent("cloud_home_repair_refused");
    try {
      await refuse(mod, actor, "bad-address");
    } finally {
      await unfail();
    }
    expect(await rows("cloud_home_repair_refused")).toHaveLength(1);
    const started = Date.now();
    await mod.flushRepairRefusalsOnShutdown();
    expect(Date.now() - started).toBeLessThan(mod.REFUSAL_AUDIT_WAIT_MS);
    expect(
      (await rows("cloud_home_repair_refused")).map((r) => r.code).sort(),
    ).toEqual(["bad-address", "not-admin"]);
    expect(mockLost).toEqual([]);
  });

  test("logLostOnExit (the process exit hook, called directly here) logs what is still pending, once; the shutdown flush writes a pending batch", async () => {
    const mod = freshModule();
    const actor = randomUUID();
    await failEvent("cloud_home_repair_refused");
    try {
      await refuse(mod, actor, "not-admin");
    } finally {
      await unfail();
    }
    mod.__test__.stopRetries();
    const lines: string[] = [];
    mod.logLostOnExit((line) => lines.push(line));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`"actor_key":"${actor}"`);
    expect(lines[0]).toContain('"count":1');
    expect(lines[0]).not.toMatch(/bay-0/);
    // (logged once)
    mod.logLostOnExit((line) => lines.push(line));
    expect(lines).toHaveLength(1);
    // another pending batch: the shutdown flush writes it, nothing logged
    const other = randomUUID();
    await failEvent("cloud_home_repair_refused");
    try {
      await refuse(mod, other, "not-admin");
    } finally {
      await unfail();
    }
    await mod.flushRepairRefusalsOnShutdown();
    expect(
      (await rows("cloud_home_repair_refused")).map((r) => r.actor_account_id),
    ).toContain(other);
    const after: string[] = [];
    mod.logLostOnExit((line) => after.push(line));
    expect(after.join("")).not.toContain(other);
  });

  test("an idle process retries its failed batch by itself (no new refusal, no sweep)", async () => {
    const mod = freshModule();
    const actor = randomUUID();
    await failEvent("cloud_home_repair_refused");
    try {
      await refuse(mod, actor, "not-admin");
    } finally {
      await unfail();
    }
    expect(await rows("cloud_home_repair_refused")).toEqual([]);
    await sleep(mod.RETRY_BASE_MS + 700);
    expect(await rows("cloud_home_repair_refused")).toEqual([
      expect.objectContaining({ actor_account_id: actor, flush_retried: true }),
    ]);
  });

  /** fail the next counting write of `actor` once its probe count reaches
   * `refusals` (after its window was read) */
  const failProbeAt = (refusals: number) =>
    pool.query(
      `ALTER TABLE compute_cloud_volume_repair_probe_counters ADD CONSTRAINT no_probe CHECK (refusals < ${refusals}) NOT VALID`,
    );
  const unfailProbe = () =>
    pool.query(
      "ALTER TABLE compute_cloud_volume_repair_probe_counters DROP CONSTRAINT no_probe",
    );
  const windowStart = async (actor: string, code = "not-admin") =>
    new Date(
      (
        await pool.query(
          "SELECT window_start FROM compute_cloud_volume_repair_refusal_counters WHERE actor_key=$1 AND code=$2",
          [actor, code],
        )
      ).rows[0].window_start,
    ).toISOString();

  test("late row: a retry after the sweep summarized its window keeps that window, late: true, and the counts sum", async () => {
    const shortWindow = 1_500;
    const a = freshModule();
    const b = freshModule();
    for (const mod of [a, b]) mod.__test__.setWindowMs(shortWindow);
    b.__test__.stopRetries();
    const actor = randomUUID();
    await refuse(b, actor, "not-admin");
    await refuse(b, actor, "not-admin", target(1));
    const w = await windowStart(actor);
    // the third fails (after it read its window), then the sweep closes it
    await failProbeAt(3);
    try {
      await refuse(b, actor, "not-admin", target(2));
    } finally {
      await unfailProbe();
    }
    await sleep(shortWindow + 100);
    expect(await a.flushRepairRefusalSummaries()).toBe(1);
    // the retry (with the next refusal, which opens a new window)
    await refuse(b, actor, "not-admin", target(3));
    const summaries = (await rows("cloud_home_repair_refused_summary")).filter(
      (r) => r.window_start === w,
    );
    expect(summaries).toEqual([
      expect.objectContaining({ suppressed_count: 1 }),
      expect.objectContaining({
        suppressed_count: 1,
        late: true,
        flush_retried: true,
      }),
    ]);
    expect(summaries[0].late).toBeUndefined();
    expect(summaries[1].window_end).toBe(summaries[0].window_end);
    // (3 refusals in w: its full row and the two summary rows)
    expect(1 + summaries.reduce((n, r) => n + r.suppressed_count, 0)).toBe(3);
    expect(await rows("cloud_home_repair_refused")).toHaveLength(2);
  });

  test("late row: the counter update fails after the window was read; the window ends, the sweep runs, another worker opens a newer one; the retry keeps the original window", async () => {
    const shortWindow = 1_500;
    const a = freshModule();
    const b = freshModule();
    for (const mod of [a, b]) mod.__test__.setWindowMs(shortWindow);
    b.__test__.stopRetries();
    const actor = randomUUID();
    await refuse(b, actor, "not-admin");
    const w = await windowStart(actor);
    // (the counter UPDATE of the second refusal fails once)
    await pool.query(
      "ALTER TABLE compute_cloud_volume_repair_refusal_counters ADD CONSTRAINT no_count CHECK (suppressed_count < 1) NOT VALID",
    );
    try {
      await refuse(b, actor, "not-admin", target(1));
    } finally {
      await pool.query(
        "ALTER TABLE compute_cloud_volume_repair_refusal_counters DROP CONSTRAINT no_count",
      );
    }
    await sleep(shortWindow + 100);
    await a.flushRepairRefusalSummaries();
    // another worker: a newer window
    await refuse(a, actor, "not-admin", target(2));
    expect(await windowStart(actor)).not.toBe(w);
    // b's retry
    await b.flushRepairRefusalSummaries();
    const summaries = await rows("cloud_home_repair_refused_summary");
    expect(summaries).toEqual([
      expect.objectContaining({
        window_start: w,
        window_end: new Date(new Date(w).valueOf() + shortWindow).toISOString(),
        suppressed_count: 1,
        late: true,
        flush_retried: true,
      }),
    ]);
    // (2 refusals in w: its full row and the late row; 1 in the newer one)
    const full = await rows("cloud_home_repair_refused");
    expect(full).toHaveLength(2);
    expect(1 + summaries[0].suppressed_count).toBe(2);
  });

  test("this host's clock never drops a batch: 3 failures and Date.now 48 hours later (database time unchanged), it is written normally", async () => {
    const mod = freshModule();
    mod.__test__.stopRetries();
    const actor = randomUUID();
    await refuse(mod, actor, "not-admin");
    await refuse(mod, actor, "not-admin");
    await pool.query(
      "ALTER TABLE compute_cloud_volume_repair_refusal_counters ADD CONSTRAINT no_count CHECK (suppressed_count < 2) NOT VALID",
    );
    try {
      await refuse(mod, actor, "not-admin");
      // (two more failed attempts: 3 in all)
      await mod.flushRepairRefusalSummaries();
      await mod.flushRepairRefusalSummaries();
    } finally {
      await pool.query(
        "ALTER TABLE compute_cloud_volume_repair_refusal_counters DROP CONSTRAINT no_count",
      );
    }
    const now = Date.now();
    const clock = jest
      .spyOn(Date, "now")
      .mockImplementation(() => now + 48 * 60 * 60 * 1000);
    try {
      await refuse(mod, actor, "not-admin");
    } finally {
      clock.mockRestore();
    }
    const { rows: hour } = await pool.query(
      "SELECT SUM(refusals)::int AS n FROM compute_cloud_volume_repair_probe_counters WHERE actor_key=$1",
      [actor],
    );
    expect(hour).toEqual([{ n: 4 }]);
    expect(await counter(actor, "not-admin")).toMatchObject({
      suppressed_count: 3,
    });
    expect(mockLost).toEqual([]);
    expect(await unknownRows()).toEqual([]);
  });

  test("shutdown with the database refusing writes: it ends within the bound and logs the lost counts", async () => {
    const mod = freshModule();
    const actor = randomUUID();
    const connect = pool.connect.bind(pool);
    // (a checkout that never answers)
    const spy = jest
      .spyOn(pool, "connect")
      .mockImplementation((() => new Promise(() => {})) as any);
    try {
      void refuse(mod, actor, "not-admin");
      const started = Date.now();
      await mod.flushRepairRefusalsOnShutdown(300);
      expect(Date.now() - started).toBeLessThan(2_000);
    } finally {
      spy.mockRestore();
      void connect;
    }
    expect(mockLost).toEqual([
      expect.objectContaining({
        why: "shutdown",
        actor_key: actor,
        code: "not-admin",
        count: 1,
        distinct_targets_capped: 1,
      }),
    ]);
    expect(JSON.stringify(mockLost)).not.toMatch(/bay-0/);
  });

  test("a failed summary write in the sweep changes nothing; a later sweep writes it once", async () => {
    const mod = freshModule();
    const actor = randomUUID();
    for (let i = 0; i < 4; i++) await refuse(mod, actor, "not-admin");
    await rollWindow();
    await failEvent("cloud_home_repair_refused_summary");
    try {
      await expect(mod.flushRepairRefusalSummaries()).rejects.toThrow();
    } finally {
      await unfail();
    }
    expect(await counter(actor, "not-admin")).toMatchObject({
      suppressed_count: 3,
    });
    expect(await mod.flushRepairRefusalSummaries()).toBe(1);
    expect(await mod.flushRepairRefusalSummaries()).toBe(0);
    expect(await rows("cloud_home_repair_refused_summary")).toEqual([
      expect.objectContaining({ suppressed_count: 3 }),
    ]);
  });

  test("a failed full row for a new window changes nothing; the refusal is carried and written later", async () => {
    const mod = freshModule();
    const actor = randomUUID();
    await failEvent("cloud_home_repair_refused");
    try {
      await refuse(mod, actor, "not-admin");
    } finally {
      await unfail();
    }
    expect(await counter(actor, "not-admin")).toBeUndefined();
    await mod.flushRepairRefusalSummaries();
    expect(await rows("cloud_home_repair_refused")).toHaveLength(1);
  });

  test("a sweep and a refusal that rolls the same window: one summary", async () => {
    const mod = freshModule();
    const actor = randomUUID();
    for (let i = 0; i < 4; i++) await refuse(mod, actor, "not-admin");
    await rollWindow();
    await Promise.all([
      mod.flushRepairRefusalSummaries(),
      refuse(mod, actor, "not-admin"),
      freshModule().flushRepairRefusalSummaries(),
    ]);
    expect(await rows("cloud_home_repair_refused_summary")).toEqual([
      expect.objectContaining({ suppressed_count: 3 }),
    ]);
  });

  test("a flood from one actor with mixed codes: at most 2 connections, counts exact, and other queries go on", async () => {
    const mod = freshModule();
    const actor = randomUUID();
    let inUse = 0;
    let maxInUse = 0;
    const connect = pool.connect.bind(pool);
    const spy = jest.spyOn(pool, "connect").mockImplementation(((
      ...args: any[]
    ) => {
      if (args.length) return (connect as any)(...args);
      return (async () => {
        const client: any = await connect();
        inUse += 1;
        maxInUse = Math.max(maxInUse, inUse);
        const release = client.release.bind(client);
        client.release = (...r: any[]) => {
          inUse -= 1;
          return release(...r);
        };
        return client;
      })();
    }) as any);
    let unrelated = 0;
    try {
      const flood = Array.from({ length: 50 }, (_, i) =>
        refuse(mod, actor, i % 2 ? "bad-address" : "not-admin", target(i)),
      );
      const started = Date.now();
      await pool.query("SELECT 1");
      unrelated = Date.now() - started;
      await Promise.all(flood);
    } finally {
      spy.mockRestore();
    }
    expect(maxInUse).toBeLessThanOrEqual(2);
    expect(unrelated).toBeLessThan(2_000);
    for (const code of ["not-admin", "bad-address"]) {
      expect(await counter(actor, code)).toMatchObject({
        suppressed_count: 24,
        n: 10,
        overflow: true,
      });
    }
    expect(await rows("cloud_home_repair_refused")).toHaveLength(2);
    const { rows: hour } = await pool.query(
      "SELECT refusals FROM compute_cloud_volume_repair_probe_counters WHERE actor_key=$1",
      [actor],
    );
    expect(hour).toEqual([{ refusals: 50 }]);
  });

  test("12 distinct targets with a restart after the 5th: 10 samples, overflow, 'more than 10' in the summary and the alert", async () => {
    const actor = randomUUID();
    let mod = freshModule();
    for (let i = 0; i < 12; i++) {
      if (i === 5) mod = freshModule();
      await refuse(mod, actor, "not-admin", target(i));
    }
    expect(await counter(actor, "not-admin")).toEqual({
      suppressed_count: 11,
      n: 10,
      overflow: true,
    });
    await rollWindow();
    await mod.flushRepairRefusalSummaries();
    const [summary] = await rows("cloud_home_repair_refused_summary");
    expect(summary.distinct_targets_capped).toBe("more than 10");
    for (let i = 12; i < 51; i++) {
      await refuse(mod, actor, "not-admin", target(i));
    }
    await mod.deliverProbingAlerts();
    const sent = await messages();
    expect(sent).toHaveLength(1);
    expect(sent[0].body).toContain("distinct targets: more than 10");
    expect(sent[0].body).not.toMatch(/distinct targets: \d{2,}/);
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

  test("probing: one alert per non-admin per day, even from two hub processes at once", async () => {
    const actor = randomUUID();
    const a = freshModule();
    const b = freshModule();
    for (let i = 0; i < 50; i++) await refuse(a, actor, "not-admin");
    await a.deliverProbingAlerts();
    expect(await messages()).toEqual([]);
    // the 51st and 52nd at once, on two processes, and both deliver at once
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    beforeInsert = async () => {
      beforeInsert = undefined;
      await gate;
    };
    await Promise.all([
      refuse(a, actor, "not-admin"),
      refuse(b, actor, "bad-address"),
    ]);
    const deliveries = Promise.all([
      a.deliverProbingAlerts(),
      b.deliverProbingAlerts(),
    ]);
    setTimeout(release, 200);
    // (each process's delivery, including the one its claim started)
    await deliveries;
    expect(await claims()).toEqual([{ state: "delivered", last_error: null }]);
    const sent = await messages();
    expect(sent).toHaveLength(1);
    expect(sent[0].subject).toMatch(
      new RegExp(`repair RPC probing: ${actor}, \\d{4}-\\d{2}-\\d{2}$`),
    );
    expect(afterCommitted).toHaveBeenCalledTimes(1);
    // more refusals that day: none more
    for (let i = 0; i < 20; i++) await refuse(a, actor, "not-admin");
    await a.deliverProbingAlerts();
    expect(await messages()).toHaveLength(1);
  });

  test("a failed send stays pending and is delivered later, without another refusal", async () => {
    const mod = freshModule();
    const actor = randomUUID();
    sendFails = true;
    for (let i = 0; i < 51; i++) await refuse(mod, actor, "not-admin");
    await mod.deliverProbingAlerts();
    const { rows: pendingRows } = await pool.query(
      "SELECT state, attempts FROM compute_cloud_volume_repair_probe_alerts",
    );
    expect(pendingRows).toEqual([
      { state: "pending", attempts: expect.any(Number) },
    ]);
    expect(pendingRows[0].attempts).toBeGreaterThanOrEqual(1);
    expect(await messages()).toEqual([]);
    sendFails = false;
    // (a new process: the sweep delivers it)
    await freshModule().flushRepairRefusalSummaries();
    expect(await messages()).toHaveLength(1);
    const { rows: done } = await pool.query(
      "SELECT state FROM compute_cloud_volume_repair_probe_alerts",
    );
    expect(done).toEqual([{ state: "delivered" }]);
  });

  test("role unknown (the admin check failed): one alert, labeled so", async () => {
    const mod = freshModule();
    const actor = randomUUID();
    roleLookupFails = true;
    await probe(mod, actor);
    for (let i = 0; i < 10; i++) await refuse(mod, actor, "not-admin");
    await mod.deliverProbingAlerts();
    const sent = await messages();
    expect(sent).toHaveLength(1);
    expect(sent[0].body).toMatch(/^Admin check failed \/ role unknown/);
    expect(await claims()).toEqual([
      { state: "delivered", last_error: "role unknown" },
    ]);
  });

  test("a confirmed site admin: no alert, the claim closed", async () => {
    const mod = freshModule();
    const actor = randomUUID();
    admins.add(actor);
    await probe(mod, actor);
    expect(await messages()).toEqual([]);
    expect(await claims()).toEqual([{ state: "admin", last_error: null }]);
  });

  test("a confirmed non-admin: the normal alert", async () => {
    const mod = freshModule();
    const actor = randomUUID();
    await probe(mod, actor);
    const sent = await messages();
    expect(sent).toHaveLength(1);
    expect(sent[0].body).toMatch(
      new RegExp(`^Account ${actor} made 51 refused`),
    );
    expect(sent[0].body).not.toMatch(/role unknown/);
    expect(await claims()).toEqual([{ state: "delivered", last_error: null }]);
  });

  test("a claim still undelivered after 7 days is expired (logged, ids only), then pruned as closed", async () => {
    const mod = freshModule();
    const actor = randomUUID();
    await pool.query(
      `INSERT INTO compute_cloud_volume_repair_probe_alerts
         (actor_key, day, state, refusals, created, attempts, last_error)
       VALUES ($1, '2026-01-01', 'pending', 60, NOW() - interval '8 days', 9, 'send failed'),
              ($1, '2026-01-02', 'pending', 60, NOW() - interval '6 days', 9, 'send failed')`,
      [actor],
    );
    await mod.pruneRepairRefusalCounters();
    const { rows: claims } = await pool.query(
      "SELECT day, state FROM compute_cloud_volume_repair_probe_alerts ORDER BY day",
    );
    expect(claims).toEqual([
      { day: "2026-01-01", state: "expired" },
      { day: "2026-01-02", state: "pending" },
    ]);
    expect(mockExpired).toEqual([
      {
        actor_key: actor,
        day: "2026-01-01",
        attempts: 9,
        last_error: "send failed",
      },
    ]);
    await pool.query(
      "UPDATE compute_cloud_volume_repair_probe_alerts SET closed_at = NOW() - interval '49 hours' WHERE state='expired'",
    );
    await mod.pruneRepairRefusalCounters();
    const { rows: left } = await pool.query(
      "SELECT day FROM compute_cloud_volume_repair_probe_alerts",
    );
    expect(left).toEqual([{ day: "2026-01-02" }]);
  });

  test("retention: a backlog of expired receipts is pruned in chunks in one pass; younger ones stay", async () => {
    const mod = freshModule();
    await pool.query(
      `INSERT INTO compute_cloud_volume_repair_refusal_receipts (batch_id, actor_key, created)
       SELECT gen_random_uuid(), 'invalid', NOW() - interval '49 hours' FROM generate_series(1, 1001)`,
    );
    await pool.query(
      `INSERT INTO compute_cloud_volume_repair_refusal_receipts (batch_id, actor_key, created)
       SELECT gen_random_uuid(), 'invalid', NOW() - interval '47 hours' FROM generate_series(1, 3)`,
    );
    await mod.pruneRepairRefusalCounters();
    const { rows: left } = await pool.query(
      "SELECT COUNT(*)::int AS n FROM compute_cloud_volume_repair_refusal_receipts",
    );
    expect(left).toEqual([{ n: 3 }]);
  });

  test("retention: old idle counters, probe hours, receipts and closed claims go; owed summaries and pending alerts stay", async () => {
    const mod = freshModule();
    const idle = randomUUID();
    const owed = randomUUID();
    await refuse(mod, idle, "not-admin");
    await refuse(mod, owed, "not-admin");
    await refuse(mod, owed, "not-admin");
    await pool.query(
      "UPDATE compute_cloud_volume_repair_refusal_counters SET window_start = NOW() - interval '25 hours'",
    );
    await pool.query(
      "UPDATE compute_cloud_volume_repair_probe_counters SET hour_start = date_trunc('hour', NOW()) - interval '49 hours'",
    );
    await pool.query(
      `INSERT INTO compute_cloud_volume_repair_probe_alerts
         (actor_key, day, state, refusals, created, attempts, closed_at)
       VALUES ($1, '2026-01-01', 'delivered', 60, NOW(), 0, NOW() - interval '49 hours'),
              ($1, '2026-01-02', 'pending', 60, NOW(), 0, NULL)`,
      [idle],
    );
    await pool.query(
      "UPDATE compute_cloud_volume_repair_refusal_receipts SET created = NOW() - interval '49 hours' WHERE actor_key=$1",
      [idle],
    );
    await mod.pruneRepairRefusalCounters();
    expect(await counter(idle, "not-admin")).toBeUndefined();
    const { rows: receipts } = await pool.query(
      "SELECT actor_key FROM compute_cloud_volume_repair_refusal_receipts",
    );
    expect(receipts.map((r) => r.actor_key)).toEqual([owed, owed]);
    // (owed a summary: kept, and summarized by the sweep)
    expect(await counter(owed, "not-admin")).toMatchObject({
      suppressed_count: 1,
    });
    const { rows: hours } = await pool.query(
      "SELECT 1 FROM compute_cloud_volume_repair_probe_counters",
    );
    expect(hours).toEqual([]);
    const { rows: alertRows } = await pool.query(
      "SELECT state FROM compute_cloud_volume_repair_probe_alerts",
    );
    expect(alertRows).toEqual([{ state: "pending" }]);
    // a pruned key's next refusal is written in full
    await refuse(mod, idle, "not-admin");
    expect(
      (await rows("cloud_home_repair_refused")).filter(
        (r) => r.actor_account_id === idle,
      ),
    ).toHaveLength(2);
  });
});
