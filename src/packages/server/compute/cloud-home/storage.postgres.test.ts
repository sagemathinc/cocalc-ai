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
  readMeterGeneration,
  renewMeterWriter,
  rollMeterDays,
  startMeterWriter,
  storageMeterStatus,
  type MeterWriter,
} from "./meter";
import {
  claimDue,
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
          detached_at, delete_requested_at, created_at)
       VALUES ($1,$2,$3,'home','site-vmhome-weur',$4,'inst-1',$5,$6,$7,
               NOW() - ($8::float * interval '1 hour'),
               NOW() - ($9::float * interval '1 hour'),
               NOW() - ($10::float * interval '1 hour'))`,
      [
        v.id,
        v.vm_id,
        v.owner_account_id,
        over.state ?? "ready",
        over.head_generation ?? 1,
        over.stored_bytes ?? null,
        over.pushed_bytes_since_measured ?? null,
        // (times as hours ago, computed in SQL: UTC like every bay)
        over.detached_hours_ago ?? null,
        over.delete_requested_hours_ago ?? null,
        over.created_hours_ago ?? 0,
      ],
    );
    return v;
  }
  /** seconds from now to a timestamp column (in SQL, so the test's own
   * time zone doesn't matter) */
  const secondsUntil = async (id: string, column: string) =>
    Number(
      (
        await pool.query(
          `SELECT EXTRACT(EPOCH FROM ${column} - (NOW() AT TIME ZONE 'UTC')) AS s
             FROM compute_cloud_volumes WHERE id=$1`,
          [id],
        )
      ).rows[0].s,
    );
  const row = async (id: string) =>
    (await pool.query("SELECT * FROM compute_cloud_volumes WHERE id=$1", [id]))
      .rows[0];
  /** the volume's day rows, oldest first, days relative to today */
  const secondsUntilWriter = async (volume_id: string, writer_id: string) =>
    Number(
      (
        await pool.query(
          `SELECT EXTRACT(EPOCH FROM until - clock_timestamp()) AS s
             FROM compute_cloud_volume_meter_writers
            WHERE volume_id=$1 AND writer_id=$2`,
          [volume_id, writer_id],
        )
      ).rows[0].s,
    );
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
  /** a save as run.ts records it: its meter writer registered at its start,
   * and the volume's meter generation then (or, with `writer` given, that
   * writer and the generation given, e.g. both undefined: neither known) */
  const push = async (
    id: string,
    generation: number,
    bytes_added: number,
    opts: { writer?: MeterWriter; generation?: string } = {},
  ) => {
    const own = !("writer" in opts);
    const writer = own
      ? await startMeterWriter(id, "push", 60_000)
      : opts.writer;
    try {
      return await recordCloudVolumePush({
        id,
        instance: "inst-1",
        base_generation: generation - 1,
        head_snapshot: `snap-${generation}`,
        head_generation: generation,
        bytes_added,
        duration_ms: 10,
        meter_fence: {
          writer,
          generation: own ? writer?.generation : opts.generation,
        },
      });
    } finally {
      if (own) await endMeterWriter(id, writer);
    }
  };

  describe("the ledger", () => {
    test("a save is a day event on the real save path: before and after, in the save's transaction", async () => {
      const v = await volume({ stored_bytes: 1_000 });
      expect(await push(v.id, 2, 500)).toBe("recorded");
      expect(await days(v.id)).toEqual([
        { d: 0, max: 1_500, closing: 1_500, measured: null, kept: false },
      ]);
      const r = await row(v.id);
      expect(Number(r.pushed_bytes_since_measured)).toBe(500);
      // (the save's writer starting, then its record)
      expect(Number(r.meter_generation)).toBe(2);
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
        delete_requested_hours_ago: 36,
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
        detached_hours_ago: 24,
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
      // within the first 12 hours of the next UTC day (compared in SQL)
      const { rows: when } = await pool.query(
        `SELECT measure_next_at >= tomorrow AND
                measure_next_at < tomorrow + interval '12 hours' AS ok
           FROM compute_cloud_volumes,
                LATERAL (SELECT date_trunc('day', NOW() AT TIME ZONE 'UTC')
                                + interval '1 day' AS tomorrow) t
          WHERE id=$1`,
        [v.id],
      );
      expect(when[0].ok).toBe(true);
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
      expect(await secondsUntil(v.id, "measure_next_at")).toBeGreaterThan(0);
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
      let started: MeterWriter | undefined;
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
      // (the last figure stays: a failed listing is never read as a size)
      expect(Number(r.stored_bytes)).toBe(1);
      expect(r.measure_claim).toBeNull();
      expect(await secondsUntil(bad.id, "measure_next_at")).toBeGreaterThan(
        5 * 60,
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
      expect(await secondsUntil(bad.id, "measure_next_at")).toBeGreaterThan(
        15 * 60,
      );
    });
  });

  describe("a save whose meter writer wasn't registered for all of it", () => {
    /** a measurement now, by the real worker, that lists `bytes` */
    const measureNow = async (id: string, bytes: number) => {
      await onlyDue(id);
      return await measureCloudVolumeStorage({ sizer: async () => bytes });
    };

    const hideWriters = () =>
      pool.query(
        "ALTER TABLE compute_cloud_volume_meter_writers RENAME TO mw_gone",
      );
    const restoreWriters = () =>
      pool.query(
        "ALTER TABLE mw_gone RENAME TO compute_cloud_volume_meter_writers",
      );

    test("registering failed, a measurement counted the upload before the record: no false peak, measured again now", async () => {
      const v = await volume({ stored_bytes: 100 });
      // registering the writer fails (its table is gone, and stays gone
      // through the record: the HEAD is recorded all the same)
      await hideWriters();
      try {
        const writer = await startMeterWriter(v.id, "push", 60_000);
        expect(writer).toBeUndefined();
        // read before the upload, as run.ts does
        const generation = await readMeterGeneration(v.id);
        expect(generation).toBeDefined();
        // the upload is in R2; a measurement lists it, before the record
        // (the measurement itself can't see the writers table either: done
        //  here as the worker's accept would, moving the generation)
        await pool.query(
          `UPDATE compute_cloud_volumes
              SET stored_bytes=160, stored_bytes_at=NOW(), measured_at=NOW(),
                  pushed_bytes_since_measured=0,
                  meter_generation=COALESCE(meter_generation, 0) + 1
            WHERE id=$1`,
          [v.id],
        );
        expect(await push(v.id, 2, 60, { writer, generation })).toBe(
          "recorded",
        );
      } finally {
        await restoreWriters();
      }
      const r = await row(v.id);
      expect(Number(r.head_generation)).toBe(2);
      expect(Number(r.last_push_bytes)).toBe(60);
      expect(Number(r.pushed_bytes_since_measured)).toBe(0);
      // due for a measurement now
      expect(await secondsUntil(v.id, "measure_next_at")).toBeLessThanOrEqual(
        0,
      );
    });

    test("the real worker measures during an unregistered upload: the record adds nothing, the day stays at the real size", async () => {
      const v = await volume({ stored_bytes: 100 });
      await hideWriters();
      const writer = await startMeterWriter(v.id, "push", 60_000);
      await restoreWriters();
      expect(writer).toBeUndefined();
      const generation = await readMeterGeneration(v.id);
      expect(await measureNow(v.id, 160)).toEqual([
        { id: v.id, outcome: "measured", bytes: 160 },
      ]);
      expect(await push(v.id, 2, 60, { writer, generation })).toBe("recorded");
      expect(await days(v.id)).toEqual([
        { d: 0, max: 160, closing: 160, measured: 160, kept: false },
      ]);
      expect(await measureNow(v.id, 160)).toEqual([
        { id: v.id, outcome: "measured", bytes: 160 },
      ]);
      expect((await days(v.id))[0].max).toBe(160);
    });

    test("a writer that expired during the save, then a measurement: the same", async () => {
      const v = await volume({ stored_bytes: 100 });
      const writer = await startMeterWriter(v.id, "push", 1);
      expect(writer).toBeDefined();
      await new Promise((r) => setTimeout(r, 20));
      // (expired: no longer holds measurements off)
      expect(await measureNow(v.id, 160)).toEqual([
        { id: v.id, outcome: "measured", bytes: 160 },
      ]);
      expect(
        await push(v.id, 2, 60, { writer, generation: writer!.generation! }),
      ).toBe("recorded");
      expect((await days(v.id))[0]).toMatchObject({ max: 160, closing: 160 });
      expect(Number((await row(v.id)).pushed_bytes_since_measured)).toBe(0);
    });

    test("the writers table gone at the record, generation moved: HEAD recorded, bytes not added", async () => {
      const v = await volume({ stored_bytes: 100 });
      const writer = await startMeterWriter(v.id, "push", 60_000);
      await pool.query(
        "UPDATE compute_cloud_volumes SET meter_generation=meter_generation + 1 WHERE id=$1",
        [v.id],
      );
      await hideWriters();
      try {
        expect(
          await push(v.id, 2, 60, { writer, generation: writer!.generation! }),
        ).toBe("recorded");
      } finally {
        await restoreWriters();
      }
      const r = await row(v.id);
      expect(Number(r.head_generation)).toBe(2);
      expect(Number(r.pushed_bytes_since_measured)).toBe(0);
    });

    test("nothing measured since the upload began: its bytes are added, also with no writer", async () => {
      const v = await volume({ stored_bytes: 100 });
      const generation = await readMeterGeneration(v.id);
      expect(await push(v.id, 2, 60, { writer: undefined, generation })).toBe(
        "recorded",
      );
      expect((await days(v.id))[0]).toMatchObject({ max: 160, closing: 160 });
      expect(Number((await row(v.id)).pushed_bytes_since_measured)).toBe(60);
    });

    test("neither a writer nor the generation known: not added (uncertain), measured again now", async () => {
      const v = await volume({ stored_bytes: 100 });
      expect(
        await push(v.id, 2, 60, { writer: undefined, generation: undefined }),
      ).toBe("recorded");
      expect(Number((await row(v.id)).pushed_bytes_since_measured)).toBe(0);
      expect(await secondsUntil(v.id, "measure_next_at")).toBeLessThanOrEqual(
        0,
      );
    });

    test("a writer is renewed only while live, never revived", async () => {
      const v = await volume({ stored_bytes: 100 });
      const live = await startMeterWriter(v.id, "retention", 60_000);
      expect(await renewMeterWriter(v.id, live, 3_600_000)).toBe(true);
      expect(await secondsUntilWriter(v.id, live!.writer_id)).toBeGreaterThan(
        3_000,
      );
      const expired = await startMeterWriter(v.id, "retention", 1);
      await new Promise((r) => setTimeout(r, 20));
      expect(await renewMeterWriter(v.id, expired, 3_600_000)).toBe(false);
      expect(await secondsUntilWriter(v.id, expired!.writer_id)).toBeLessThan(
        0,
      );
      expect(await renewMeterWriter(v.id, undefined, 1_000)).toBe(false);
    });

    test("a writer live for the whole save: added, even if the generation moved", async () => {
      const v = await volume({ stored_bytes: 100 });
      const writer = await startMeterWriter(v.id, "push", 60_000);
      // (moved by something that isn't a measurement: none is accepted
      //  while the writer is live)
      await pool.query(
        "UPDATE compute_cloud_volumes SET meter_generation=meter_generation + 1 WHERE id=$1",
        [v.id],
      );
      expect(
        await push(v.id, 2, 60, { writer, generation: writer!.generation! }),
      ).toBe("recorded");
      expect((await days(v.id))[0]).toMatchObject({ max: 160, closing: 160 });
      await endMeterWriter(v.id, writer);
    });
  });

  describe("review round 2", () => {
    /** a pending event `daysAgo` days ago (as a failed write leaves it) */
    const pendingAt = async (
      id: string,
      events: Array<[daysAgo: number, max: number, closing: number]>,
    ) => {
      for (const [daysAgo, max, closing] of events) {
        await pool.query(
          `UPDATE compute_cloud_volumes
              SET meter_pending=COALESCE(meter_pending, '{}'::jsonb) ||
                jsonb_build_object(
                  ((NOW() AT TIME ZONE 'UTC')::date - $2::int)::text,
                  jsonb_build_object('max', $3::bigint, 'closing', $4::bigint,
                                     'measured', NULL))
            WHERE id=$1`,
          [id, daysAgo, max, closing],
        );
      }
    };

    test("pending events are replayed in order across a gap: each day before them filled first", async () => {
      const v = await volume({ stored_bytes: 90 });
      await dayRow(v.id, 3, 100, 100);
      await pendingAt(v.id, [
        [2, 150, 120],
        [0, 130, 90],
      ]);
      await rollMeterDays();
      expect(await days(v.id)).toMatchObject([
        { d: -3, max: 100, closing: 100 },
        { d: -2, max: 150, closing: 120 },
        { d: -1, max: 120, closing: 120 },
        { d: 0, max: 130, closing: 90 },
      ]);
      expect((await row(v.id)).meter_pending).toBeNull();
    });

    test("a pending event over an existing row: the maximum is kept, its later closing size replaces the row's", async () => {
      const v = await volume({ stored_bytes: 150 });
      await dayRow(v.id, 0, 100, 100);
      await pendingAt(v.id, [[0, 150, 150]]);
      // the next event flushes it first, then counts itself
      await event(v.id, { before: 150, after: 140 });
      expect(await days(v.id)).toMatchObject([
        { d: 0, max: 150, closing: 140 },
      ]);
      // and without a later event: the rollover
      const w = await volume({ stored_bytes: 150 });
      await dayRow(w.id, 0, 100, 100);
      await pendingAt(w.id, [[0, 150, 120]]);
      await rollMeterDays();
      expect(await days(w.id)).toMatchObject([
        { d: 0, max: 150, closing: 120 },
      ]);
    });

    test("a writer that starts and ends inside a listing, recording no size, still rejects it", async () => {
      const v = await volume({ stored_bytes: 100 });
      await onlyDue(v.id);
      const results = await measureCloudVolumeStorage({
        sizer: async () => {
          // e.g. a prune that reported no size
          const w = await startMeterWriter(v.id, "retention", 60_000);
          await endMeterWriter(v.id, w);
          return 70;
        },
      });
      expect(results).toEqual([{ id: v.id, outcome: "changed" }]);
      expect(Number((await row(v.id)).stored_bytes)).toBe(100);
    });

    test("an expired claim nobody took over is not accepted", async () => {
      const v = await volume({ stored_bytes: 100 });
      await onlyDue(v.id);
      const results = await measureCloudVolumeStorage({
        sizer: async () => {
          await pool.query(
            `UPDATE compute_cloud_volumes
                SET measure_claimed_until=NOW() - interval '1 second'
              WHERE id=$1`,
            [v.id],
          );
          return 55;
        },
      });
      expect(results).toEqual([{ id: v.id, outcome: "lost" }]);
      expect(Number((await row(v.id)).stored_bytes)).toBe(100);
    });

    test("a stalled listing is cancelled at its deadline, and nothing is claimed without enough budget", async () => {
      const v = await volume({ stored_bytes: 1 });
      await onlyDue(v.id);
      const started = Date.now();
      const results = await measureCloudVolumeStorage({
        deadlineMs: 200,
        minListingMs: 100,
        // a page that never arrives: only the signal ends it
        sizer: (_m, { signal }) =>
          new Promise((_, reject) =>
            signal.addEventListener("abort", () => reject(signal.reason)),
          ),
      });
      expect(results).toEqual([{ id: v.id, outcome: "failed" }]);
      expect(Date.now() - started).toBeLessThan(5_000);
      expect((await row(v.id)).measure_error).toMatch(/too long/);
      // a budget too small for a listing: nothing claimed
      await due(v.id);
      expect(
        await measureCloudVolumeStorage({
          budgetMs: 50,
          minListingMs: 1_000,
          sizer: async () => 1,
        }),
      ).toEqual([]);
      expect((await row(v.id)).measure_claim).toBeNull();
    });
  });

  describe("review round 3", () => {
    test("a claim that took too long is given back unused (no listing past the budget)", async () => {
      const v = await volume({ stored_bytes: 1 });
      await onlyDue(v.id);
      let listed = 0;
      const results = await measureCloudVolumeStorage({
        budgetMs: 500,
        minListingMs: 300,
        // the claim itself takes 400 ms: 100 ms left, under the minimum
        claim: async (...args) => {
          const claims = await claimDue(...args);
          await new Promise((r) => setTimeout(r, 400));
          return claims;
        },
        sizer: async () => {
          listed += 1;
          return 1;
        },
      });
      expect(results).toEqual([]);
      expect(listed).toBe(0);
      const r = await row(v.id);
      expect(r.measure_claim).toBeNull();
      expect(r.measure_failures ?? 0).toBe(0);
    });

    test("a lease that expires while waiting for the volume's lock: the result is lost, nothing written", async () => {
      const v = await volume({ stored_bytes: 100 });
      await onlyDue(v.id);
      const locker = await pool.connect();
      try {
        const results = await measureCloudVolumeStorage({
          sizer: async () => {
            // 300 ms of lease left; another transaction holds the row 600 ms
            await pool.query(
              `UPDATE compute_cloud_volumes
                  SET measure_claimed_until=clock_timestamp() + interval '300 milliseconds'
                WHERE id=$1`,
              [v.id],
            );
            await locker.query("BEGIN");
            await locker.query(
              "SELECT 1 FROM compute_cloud_volumes WHERE id=$1 FOR UPDATE",
              [v.id],
            );
            setTimeout(() => void locker.query("COMMIT"), 600);
            return 333;
          },
        });
        expect(results).toEqual([{ id: v.id, outcome: "lost" }]);
      } finally {
        locker.release();
      }
      expect(Number((await row(v.id)).stored_bytes)).toBe(100);
      expect(await days(v.id)).toEqual([]);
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
    // never measured, created 3 days ago: overdue since then
    await volume({ stored_bytes: 5, created_hours_ago: 72 });
    await pool.query(
      `UPDATE compute_cloud_volumes SET measure_next_at=NULL
        WHERE created_at < NOW() - interval '71 hours'`,
    );
    const gone = await volume({ state: "deleting" });
    await dayRow(gone.id, 3, 10, 10);
    const s = await storageMeterStatus();
    expect(s).toMatchObject({
      live: 3,
      overdue: 2,
      failing: 1,
      pending: 1,
      uncovered: 1,
    });
    expect(s.oldest_overdue_ms).toBeGreaterThan(71 * 3600_000);
    expect(s.oldest_measurement_age_ms).toBeGreaterThan(71 * 3600_000);
  });
});
