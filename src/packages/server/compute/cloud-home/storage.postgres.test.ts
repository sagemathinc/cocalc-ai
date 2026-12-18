/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { managedPostgresTestDatabase } from "../../test/real-postgres";
import { METER_TEST_DDL } from "./test/meter-schema";

// Opt-in real PostgreSQL test (COCALC_TEST_MANAGED_POSTGRES_DB): the cloud
// /home storage meter (meter.ts, storage.ts). Every change of a volume's
// size is a day event in the change's transaction; days without one get
// the previous closing size; measurements are claimed, rejected if the
// volume changed while they listed, and retried per volume.
const database = managedPostgresTestDatabase("cloud_home_storage_test");
const describePostgres = database ? describe : describe.skip;
const schema = `cloud_storage_test_${randomUUID().replaceAll("-", "")}`;
let pool: Pool;

jest.mock("@cocalc/database/pool", () => ({
  __esModule: true,
  default: () => pool,
}));
jest.mock("@cocalc/backend/logger", () => ({
  __esModule: true,
  default: () => ({
    info: () => {},
    warn: () => {},
    debug: () => {},
    error: () => {},
  }),
}));

import {
  endMeterWriter,
  inTransaction,
  recordMeterEvent,
  rollMeterDays,
  startMeterWriter,
  storageMeterStatus,
} from "./meter";
import {
  measureCloudVolumeStorage,
  runStorageMeter,
  type MeasuredVolume,
} from "./storage";
import { recordCloudVolumePush } from "./volumes";

describePostgres("cloud /home storage meter (real PostgreSQL)", () => {
  beforeAll(async () => {
    const admin = new Pool({ database });
    try {
      await admin.query(`CREATE SCHEMA ${schema}`);
    } finally {
      await admin.end();
    }
    pool = new Pool({
      database,
      max: 6,
      options: `-c search_path=${schema} -c statement_timeout=15000 -c timezone=UTC`,
    });
    // as created from util/db-schema/compute-cloud-volumes.ts (the columns
    // the meter and the save record use)
    await pool.query(`
      CREATE TABLE compute_cloud_volumes(
        id uuid PRIMARY KEY, vm_id uuid, owner_account_id uuid,
        role varchar(16), bucket text, state varchar(16),
        head_snapshot text, head_generation bigint, restored_instance text,
        last_push_at timestamp, last_push_bytes bigint, last_push_ms bigint,
        error text, push_skipped_since timestamp, updated_at timestamp);
    `);
    await pool.query(METER_TEST_DDL);
  });

  afterAll(async () => {
    await pool?.query(`DROP SCHEMA ${schema} CASCADE`);
    await pool?.end();
  });

  async function volume(over: Record<string, any> = {}) {
    const v = {
      id: randomUUID(),
      vm_id: randomUUID(),
      owner_account_id: randomUUID(),
      ...over,
    };
    await pool.query(
      `INSERT INTO compute_cloud_volumes
         (id, vm_id, owner_account_id, role, bucket, state, restored_instance,
          head_generation, stored_bytes, pushed_bytes_since_measured,
          detached_at, delete_requested_at)
       VALUES ($1,$2,$3,'home','site-vmhome-weur',$4,'inst-1',$5,$6,$7,$8,$9)`,
      [
        v.id,
        v.vm_id,
        v.owner_account_id,
        over.state ?? "ready",
        over.head_generation ?? 1,
        over.stored_bytes ?? null,
        over.pushed_bytes_since_measured ?? null,
        over.detached_at ?? null,
        over.delete_requested_at ?? null,
      ],
    );
    return v;
  }
  const row = async (id: string) =>
    (await pool.query("SELECT * FROM compute_cloud_volumes WHERE id=$1", [id]))
      .rows[0];
  /** the volume's day rows, oldest first, days relative to today */
  const days = async (id: string) =>
    (
      await pool.query(
        `SELECT (day - (NOW() AT TIME ZONE 'UTC')::date) AS d,
                max_bytes::text AS max, closing_bytes::text AS closing,
                measured_bytes::text AS measured, kept, vm_id
           FROM compute_cloud_volume_storage_days WHERE volume_id=$1
          ORDER BY day`,
        [id],
      )
    ).rows.map((r) => ({
      d: Number(r.d),
      max: Number(r.max),
      closing: r.closing == null ? null : Number(r.closing),
      measured: r.measured == null ? null : Number(r.measured),
      kept: r.kept,
    }));
  /** a day row `daysAgo` days ago */
  const dayRow = (id: string, daysAgo: number, max: number, closing: number) =>
    pool.query(
      `INSERT INTO compute_cloud_volume_storage_days
         (volume_id, day, max_bytes, closing_bytes, updated_at)
       VALUES ($1, (NOW() AT TIME ZONE 'UTC')::date - $2::int, $3, $4, NOW())`,
      [id, daysAgo, max, closing],
    );
  const event = (
    id: string,
    e: { before: number; after: number; measured?: number },
  ) => inTransaction((client) => recordMeterEvent(client, id, e));
  const due = (id: string) =>
    pool.query(
      "UPDATE compute_cloud_volumes SET measure_next_at=NULL WHERE id=$1",
      [id],
    );
  /** only these volumes are due (the others measured long ago) */
  async function onlyDue(...ids: string[]) {
    await pool.query(
      `UPDATE compute_cloud_volumes SET measure_next_at=NOW() + interval '1 day'
        WHERE NOT (id = ANY($1::uuid[]))`,
      [ids],
    );
    for (const id of ids) await due(id);
  }
  const push = (id: string, generation: number, bytes_added: number) =>
    recordCloudVolumePush({
      id,
      instance: "inst-1",
      base_generation: generation - 1,
      head_snapshot: `snap-${generation}`,
      head_generation: generation,
      bytes_added,
      duration_ms: 10,
    });

  describe("the ledger", () => {
    test("a save is a day event on the real save path: before and after, in the save's transaction", async () => {
      const v = await volume({ stored_bytes: 1_000 });
      expect(await push(v.id, 2, 500)).toBe("recorded");
      expect(await days(v.id)).toEqual([
        { d: 0, max: 1_500, closing: 1_500, measured: null, kept: false },
      ]);
      const r = await row(v.id);
      expect(Number(r.pushed_bytes_since_measured)).toBe(500);
      expect(Number(r.meter_generation)).toBe(1);
      // a refused save (head moved) changes nothing
      expect(await push(v.id, 2, 700)).not.toBe("recorded");
      expect((await days(v.id))[0].max).toBe(1_500);
    });

    test("the day's maximum includes the opening size; the closing size follows the last event", async () => {
      const v = await volume();
      await event(v.id, { before: 0, after: 900 });
      // pruned to 300 the same day: the maximum stays, the closing drops
      await event(v.id, { before: 900, after: 300 });
      expect(await days(v.id)).toMatchObject([
        { d: 0, max: 900, closing: 300 },
      ]);
    });

    test("days without an event get the previous closing size, also when runs were missed", async () => {
      const v = await volume({ stored_bytes: 400 });
      // the last row 4 days ago: its peak 1000, it closed at 400
      await dayRow(v.id, 4, 1_000, 400);
      await rollMeterDays();
      expect(await days(v.id)).toMatchObject([
        { d: -4, max: 1_000, closing: 400 },
        { d: -3, max: 400, closing: 400 },
        { d: -2, max: 400, closing: 400 },
        { d: -1, max: 400, closing: 400 },
        { d: 0, max: 400, closing: 400 },
      ]);
      // again: nothing more
      await rollMeterDays();
      expect(await days(v.id)).toHaveLength(5);
    });

    test("an event after missed days fills them first, then counts today's opening size", async () => {
      const v = await volume({ stored_bytes: 400 });
      await dayRow(v.id, 2, 700, 400);
      await event(v.id, { before: 400, after: 250 });
      expect(await days(v.id)).toMatchObject([
        { d: -2, max: 700, closing: 400 },
        { d: -1, max: 400, closing: 400 },
        { d: 0, max: 400, closing: 250 },
      ]);
    });

    test("a deleting volume gets rows through the day its deletion was requested, not after", async () => {
      const v = await volume({
        state: "deleting",
        stored_bytes: 800,
        delete_requested_at: new Date(Date.now() - 36 * 3600_000),
      });
      await dayRow(v.id, 5, 800, 800);
      await rollMeterDays();
      const rows = await days(v.id);
      const deleteDay = Number(
        (
          await pool.query(
            `SELECT ((NOW() - interval '36 hours') AT TIME ZONE 'UTC')::date
                    - (NOW() AT TIME ZONE 'UTC')::date AS d`,
          )
        ).rows[0].d,
      );
      expect(rows.map((r) => r.d)).toEqual(
        Array.from({ length: 6 + deleteDay }, (_, i) => i - 5),
      );
      expect(rows.every((r) => r.max === 800)).toBe(true);
    });

    test("no rows at size 0; a volume never metered starts at its estimate", async () => {
      const empty = await volume();
      const old = await volume({
        stored_bytes: 300,
        pushed_bytes_since_measured: 20,
      });
      const closedAtZero = await volume();
      await dayRow(closedAtZero.id, 3, 50, 0);
      await rollMeterDays();
      expect(await days(empty.id)).toEqual([]);
      expect(await days(old.id)).toMatchObject([
        { d: 0, max: 320, closing: 320 },
      ]);
      expect(await days(closedAtZero.id)).toHaveLength(1);
      // an event to size 0 writes no row
      await event(empty.id, { before: 0, after: 0 });
      expect(await days(empty.id)).toEqual([]);
    });

    test("kept days are marked (the volume detached from its deleted VM)", async () => {
      const v = await volume({
        stored_bytes: 100,
        detached_at: new Date(Date.now() - 24 * 3600_000),
      });
      await dayRow(v.id, 3, 100, 100);
      await rollMeterDays();
      const rows = await days(v.id);
      expect(rows.find((r) => r.d === -3)!.kept).toBeNull();
      expect(rows.find((r) => r.d === -2)!.kept).toBe(false);
      expect(rows.find((r) => r.d === 0)!.kept).toBe(true);
    });

    test("a failed day write never fails the save: kept on the volume, written later", async () => {
      const v = await volume({ stored_bytes: 1_000 });
      await pool.query(
        "ALTER TABLE compute_cloud_volume_storage_days RENAME TO storage_days_away",
      );
      try {
        expect(await push(v.id, 2, 500)).toBe("recorded");
      } finally {
        await pool.query(
          "ALTER TABLE storage_days_away RENAME TO compute_cloud_volume_storage_days",
        );
      }
      const r = await row(v.id);
      expect(Number(r.pushed_bytes_since_measured)).toBe(500);
      expect(Object.values(r.meter_pending)).toEqual([
        { max: 1_500, closing: 1_500, measured: null },
      ]);
      await rollMeterDays();
      expect(await days(v.id)).toMatchObject([
        { d: 0, max: 1_500, closing: 1_500 },
      ]);
      expect((await row(v.id)).meter_pending).toBeNull();
    });
  });

  describe("measurements", () => {
    test("a measurement corrects the estimate and is a day event; next once in the next UTC day", async () => {
      const v = await volume({
        stored_bytes: 1_000,
        pushed_bytes_since_measured: 200,
      });
      await onlyDue(v.id);
      const results = await measureCloudVolumeStorage({
        sizer: async () => 1_100,
      });
      expect(results).toEqual([
        { id: v.id, outcome: "measured", bytes: 1_100 },
      ]);
      const r = await row(v.id);
      expect(Number(r.stored_bytes)).toBe(1_100);
      expect(Number(r.pushed_bytes_since_measured)).toBe(0);
      expect(r.measure_claim).toBeNull();
      const next = new Date(r.measure_next_at).valueOf();
      const tomorrow = new Date();
      tomorrow.setUTCHours(24, 0, 0, 0);
      expect(next).toBeGreaterThanOrEqual(tomorrow.valueOf());
      expect(next).toBeLessThan(tomorrow.valueOf() + 12 * 3600_000);
      // before: the estimate 1200; after: 1100
      expect(await days(v.id)).toMatchObject([
        { d: 0, max: 1_200, closing: 1_100, measured: 1_100 },
      ]);
      // not due again today
      expect(await measureCloudVolumeStorage({ sizer: async () => 1 })).toEqual(
        [],
      );
    });

    test("a save recorded while listing: the result is rejected and retried, nothing counted twice", async () => {
      const v = await volume({ stored_bytes: 100 });
      await onlyDue(v.id);
      // the listing sees the save's 60 bytes, and the save is recorded
      const results = await measureCloudVolumeStorage({
        sizer: async () => {
          expect(await push(v.id, 2, 60)).toBe("recorded");
          return 160;
        },
      });
      expect(results).toEqual([{ id: v.id, outcome: "changed" }]);
      let r = await row(v.id);
      // the estimate is the save's: 100 + 60, not 160 + 60
      expect(Number(r.stored_bytes)).toBe(100);
      expect(Number(r.pushed_bytes_since_measured)).toBe(60);
      expect(new Date(r.measure_next_at).valueOf()).toBeGreaterThan(Date.now());
      expect(await days(v.id)).toMatchObject([
        { d: 0, max: 160, closing: 160 },
      ]);
      // retried: accepted
      await due(v.id);
      expect(
        await measureCloudVolumeStorage({ sizer: async () => 161 }),
      ).toEqual([{ id: v.id, outcome: "measured", bytes: 161 }]);
      r = await row(v.id);
      expect(Number(r.stored_bytes)).toBe(161);
      expect(Number(r.pushed_bytes_since_measured)).toBe(0);
      expect(await days(v.id)).toMatchObject([
        { d: 0, max: 161, closing: 161, measured: 161 },
      ]);
    });

    test("a save in progress: not measured; one that starts while listing: rejected", async () => {
      const v = await volume({ stored_bytes: 100 });
      await onlyDue(v.id);
      const writer = await startMeterWriter(v.id, "push", 60_000);
      expect(await measureCloudVolumeStorage({ sizer: async () => 1 })).toEqual(
        [],
      );
      await endMeterWriter(v.id, writer);
      let started: string | undefined;
      expect(
        await measureCloudVolumeStorage({
          sizer: async () => {
            started = await startMeterWriter(v.id, "retention", 60_000);
            return 90;
          },
        }),
      ).toEqual([{ id: v.id, outcome: "changed" }]);
      await endMeterWriter(v.id, started);
      expect(Number((await row(v.id)).stored_bytes)).toBe(100);
      // a writer whose process died expires
      await pool.query(
        `INSERT INTO compute_cloud_volume_meter_writers
           (volume_id, writer_id, kind, started_at, until)
         VALUES ($1, $2, 'push', NOW() - interval '2 hours',
                 NOW() - interval '1 minute')`,
        [v.id, randomUUID()],
      );
      await due(v.id);
      expect(await runStorageMeter({ sizer: async () => 95 })).toMatchObject({
        measured: [{ id: v.id, outcome: "measured" }],
      });
      expect(
        (
          await pool.query(
            "SELECT 1 FROM compute_cloud_volume_meter_writers WHERE volume_id=$1",
            [v.id],
          )
        ).rowCount,
      ).toBe(0);
    });

    test("overlapping passes: each volume is measured by one; an expired claim's late result is dropped", async () => {
      const v = await volume({
        stored_bytes: 100,
        pushed_bytes_since_measured: 40,
      });
      await onlyDue(v.id);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let listing!: () => void;
      const started = new Promise<void>((resolve) => (listing = resolve));
      const first = measureCloudVolumeStorage({
        sizer: async () => {
          listing();
          await gate;
          return 130;
        },
      });
      await started;
      // a second pass meanwhile finds nothing to claim
      expect(
        await measureCloudVolumeStorage({ sizer: async () => 999 }),
      ).toEqual([]);
      // the first claim expires (its worker is slow); a third pass measures
      await pool.query(
        `UPDATE compute_cloud_volumes
            SET measure_claimed_until=NOW() - interval '1 second' WHERE id=$1`,
        [v.id],
      );
      expect(
        await measureCloudVolumeStorage({ sizer: async () => 140 }),
      ).toEqual([{ id: v.id, outcome: "measured", bytes: 140 }]);
      release();
      expect(await first).toEqual([{ id: v.id, outcome: "lost" }]);
      const r = await row(v.id);
      expect(Number(r.stored_bytes)).toBe(140);
      expect(Number(r.pushed_bytes_since_measured)).toBe(0);
      expect(await days(v.id)).toMatchObject([
        { d: 0, max: 140, closing: 140, measured: 140 },
      ]);
    });

    test("a volume deleted while listing: nothing written", async () => {
      const v = await volume({ stored_bytes: 50 });
      await onlyDue(v.id);
      expect(
        await measureCloudVolumeStorage({
          sizer: async () => {
            await pool.query(
              "UPDATE compute_cloud_volumes SET state='deleting' WHERE id=$1",
              [v.id],
            );
            return 99;
          },
        }),
      ).toEqual([{ id: v.id, outcome: "lost" }]);
      expect(Number((await row(v.id)).stored_bytes)).toBe(50);
      expect(await days(v.id)).toEqual([]);
    });

    test("a failing volume backs off and doesn't hold up the others; each listing gets a deadline", async () => {
      const bad = await volume({ stored_bytes: 1 });
      const good = await volume({ stored_bytes: 2 });
      await onlyDue(bad.id, good.id);
      const deadlines: number[] = [];
      const t0 = Date.now();
      const results = await measureCloudVolumeStorage({
        batch: 1,
        deadlineMs: 1_000,
        sizer: async (m: MeasuredVolume, { deadline }) => {
          deadlines.push(deadline);
          if (m.id === bad.id) throw new Error("R2 unreachable");
          return 7;
        },
      });
      expect(results).toEqual(
        expect.arrayContaining([
          { id: bad.id, outcome: "failed" },
          { id: good.id, outcome: "measured", bytes: 7 },
        ]),
      );
      expect(results).toHaveLength(2);
      for (const d of deadlines) {
        expect(d).toBeGreaterThanOrEqual(t0 + 1_000);
        expect(d).toBeLessThanOrEqual(Date.now() + 1_000);
      }
      const r = await row(bad.id);
      expect(r.measure_failures).toBe(1);
      expect(r.measure_error).toMatch(/R2 unreachable/);
      expect(r.measure_claim).toBeNull();
      expect(new Date(r.measure_next_at).valueOf()).toBeGreaterThan(
        Date.now() + 5 * 60_000,
      );
      // the backoff doubles
      await due(bad.id);
      await measureCloudVolumeStorage({
        sizer: async () => {
          throw new Error("still");
        },
      });
      const r2 = await row(bad.id);
      expect(r2.measure_failures).toBe(2);
      expect(new Date(r2.measure_next_at).valueOf()).toBeGreaterThan(
        Date.now() + 15 * 60_000,
      );
    });
  });

  test("the status for the health report: overdue, failing, pending and missing days", async () => {
    // only this test's volumes
    await pool.query("DELETE FROM compute_cloud_volume_storage_days");
    await pool.query("DELETE FROM compute_cloud_volumes");
    const fine = await volume({ stored_bytes: 10 });
    await dayRow(fine.id, 1, 10, 10);
    const late = await volume({ stored_bytes: 10 });
    await pool.query(
      `UPDATE compute_cloud_volumes
          SET measure_next_at=NOW() - interval '30 hours', measure_failures=2,
              meter_pending='{"2026-12-01": {"max": 1}}'
        WHERE id=$1`,
      [late.id],
    );
    // metered 3 days ago, no row for yesterday
    await dayRow(late.id, 3, 10, 10);
    const gone = await volume({ state: "deleting" });
    await dayRow(gone.id, 3, 10, 10);
    const s = await storageMeterStatus();
    expect(s).toMatchObject({
      live: 2,
      overdue: 1,
      failing: 1,
      pending: 1,
      uncovered: 1,
    });
    expect(s.oldest_overdue_ms).toBeGreaterThan(29 * 3600_000);
  });
});
