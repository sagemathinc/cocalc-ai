/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The storage meter's ledger (see docs: The storage meter):
// compute_cloud_volume_storage_days has one row per volume per UTC day it
// stored anything: the day's largest size (max_bytes) and its size at the
// end of the day (closing_bytes).
//
// - Every change of a volume's stored size is a meter event: a recorded
//   save, a retention run that reported the size, and a measurement. It
//   writes the size before and after the change into the day's row, in the
//   same transaction as the change, under the volume's row lock, so events
//   are in commit order and bound to their transaction's day. The size
//   before the first event of a day is the previous closing size, so the
//   day's maximum includes the opening size.
// - Days without an event get a row too, at the previous closing size (the
//   gap fill): before each event, and in the daily rollover for every
//   volume, up to today, or for a deleting volume up to the day its
//   deletion was requested. Days at size 0 get no row.
// - Metering never fails a save: if writing the day fails, the event is
//   kept on the volume (meter_pending) and written by the next event or
//   rollover.
// - A save or retention run in progress is a "writer": a measurement isn't
//   started while one is registered and is rejected if one ran meanwhile
//   (storage.ts).

import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import getLogger from "@cocalc/backend/logger";
import getPool from "@cocalc/database/pool";

const logger = getLogger("server:compute:cloud-home:meter");

/** Today (UTC) in SQL. NOW() is the transaction's start. */
const TODAY = `(NOW() AT TIME ZONE 'UTC')::date`;

/** The UTC day of a timestamp column (stored in the session's time zone). */
function utcDay(column: string): string {
  return `((${column} AT TIME ZONE current_setting('TimeZone')) AT TIME ZONE 'UTC')::date`;
}

/** Whether the volume was kept (no VM) on the row's day: a volume is
 * detached from its VM once, when the VM is deleted, and never attached
 * again; charging tells funded-VM days from owner-paid kept days by this. */
function keptOn(day: string): string {
  return `(v.detached_at IS NOT NULL AND ${utcDay("v.detached_at")} <= ${day})`;
}

/** The size the hub knows for a volume, in SQL. */
export const VOLUME_ESTIMATE_SQL = `(COALESCE(stored_bytes, 0) + COALESCE(pushed_bytes_since_measured, 0))`;

function bytes(n: number | null | undefined): number {
  return Number.isFinite(Number(n)) ? Math.max(0, Math.round(Number(n))) : 0;
}

/** Fill the days after the volume's last row, through `through` (SQL
 * date), at the last row's closing size (unless it was 0). */
async function fillGap(
  client: PoolClient,
  volume_id: string,
  through: string,
): Promise<void> {
  await client.query(
    `INSERT INTO compute_cloud_volume_storage_days
       (volume_id, day, owner_account_id, vm_id, kept, max_bytes,
        closing_bytes, updated_at)
     SELECT v.id, g.day::date, v.owner_account_id,
            COALESCE(v.vm_id, v.detached_from_vm_id),
            ${keptOn("g.day::date")}, l.closing, l.closing, NOW()
       FROM compute_cloud_volumes v
       JOIN LATERAL (
         SELECT day,
                COALESCE(closing_bytes, measured_bytes, max_bytes) AS closing
           FROM compute_cloud_volume_storage_days
          WHERE volume_id=v.id ORDER BY day DESC LIMIT 1) l ON true
       CROSS JOIN LATERAL generate_series(l.day + 1, ${through},
                                          interval '1 day') AS g(day)
      WHERE v.id=$1 AND l.closing > 0
     ON CONFLICT (volume_id, day) DO NOTHING`,
    [volume_id],
  );
}

/** Write one day's event: the day's maximum is at least `max`, its closing
 * size is `closing` (when given; an existing row keeps its own otherwise). */
async function writeDay(
  client: PoolClient,
  volume_id: string,
  day: string,
  { max, closing, measured }: DayEvent,
): Promise<void> {
  if (max <= 0) {
    // no row for a day at size 0; an existing one closes at 0
    if (closing != null) {
      await client.query(
        `UPDATE compute_cloud_volume_storage_days
            SET closing_bytes=$2, updated_at=NOW()
          WHERE volume_id=$1 AND day=${day}`,
        [volume_id, closing],
      );
    }
    return;
  }
  await client.query(
    `INSERT INTO compute_cloud_volume_storage_days
       (volume_id, day, owner_account_id, vm_id, kept, max_bytes,
        closing_bytes, measured_bytes, updated_at)
     SELECT v.id, ${day}, v.owner_account_id,
            COALESCE(v.vm_id, v.detached_from_vm_id), ${keptOn(day)},
            $2, COALESCE($3::bigint, $2), $4, NOW()
       FROM compute_cloud_volumes v WHERE v.id=$1
     ON CONFLICT (volume_id, day) DO UPDATE SET
       max_bytes=GREATEST(compute_cloud_volume_storage_days.max_bytes,
                          EXCLUDED.max_bytes),
       closing_bytes=CASE WHEN $3::bigint IS NULL
                          THEN compute_cloud_volume_storage_days.closing_bytes
                          ELSE EXCLUDED.closing_bytes END,
       measured_bytes=COALESCE(EXCLUDED.measured_bytes,
                               compute_cloud_volume_storage_days.measured_bytes),
       owner_account_id=EXCLUDED.owner_account_id,
       vm_id=COALESCE(EXCLUDED.vm_id, compute_cloud_volume_storage_days.vm_id),
       kept=compute_cloud_volume_storage_days.kept OR EXCLUDED.kept,
       updated_at=NOW()`,
    [volume_id, max, closing ?? null, measured ?? null],
  );
}

interface DayEvent {
  max: number;
  closing?: number | null;
  measured?: number | null;
}

/** Write the events kept on the volume because writing them failed. */
async function flushPending(
  client: PoolClient,
  volume_id: string,
): Promise<void> {
  const { rows } = await client.query(
    `SELECT meter_pending FROM compute_cloud_volumes
      WHERE id=$1 AND meter_pending IS NOT NULL`,
    [volume_id],
  );
  const pending = rows[0]?.meter_pending;
  if (!pending || typeof pending !== "object") return;
  for (const day of Object.keys(pending).sort()) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
    const e = pending[day] ?? {};
    // the day's own later events (if any) keep their closing size
    await client.query(
      `INSERT INTO compute_cloud_volume_storage_days
         (volume_id, day, owner_account_id, vm_id, kept, max_bytes,
          closing_bytes, measured_bytes, updated_at)
       SELECT v.id, $2::date, v.owner_account_id,
              COALESCE(v.vm_id, v.detached_from_vm_id), ${keptOn("$2::date")},
              $3, $4, $5, NOW()
         FROM compute_cloud_volumes v WHERE v.id=$1 AND $3::bigint > 0
       ON CONFLICT (volume_id, day) DO UPDATE SET
         max_bytes=GREATEST(compute_cloud_volume_storage_days.max_bytes,
                            EXCLUDED.max_bytes),
         measured_bytes=COALESCE(compute_cloud_volume_storage_days.measured_bytes,
                                 EXCLUDED.measured_bytes),
         updated_at=NOW()`,
      [
        volume_id,
        day,
        bytes(e.max),
        bytes(e.closing ?? e.max),
        e.measured == null ? null : bytes(e.measured),
      ],
    );
  }
  await client.query(
    `UPDATE compute_cloud_volumes SET meter_pending=NULL WHERE id=$1`,
    [volume_id],
  );
}

/** A change of the volume's stored size from `before` to `after` bytes
 * (`measured`: the size a measurement found), in the caller's transaction,
 * which holds the volume's row lock (it changed the row). Never throws for
 * the meter's own failures: the event is then kept on the volume. */
export async function recordMeterEvent(
  client: PoolClient,
  volume_id: string,
  event: { before: number; after: number; measured?: number | null },
): Promise<void> {
  const before = bytes(event.before);
  const after = bytes(event.after);
  const measured = event.measured == null ? null : bytes(event.measured);
  await client.query("SAVEPOINT cloud_home_meter");
  try {
    await flushPending(client, volume_id);
    // the days since the last event, through yesterday
    await fillGap(client, volume_id, `${TODAY} - 1`);
    await writeDay(client, volume_id, TODAY, {
      max: Math.max(before, after),
      closing: after,
      measured,
    });
    await client.query("RELEASE SAVEPOINT cloud_home_meter");
  } catch (err) {
    await client.query("ROLLBACK TO SAVEPOINT cloud_home_meter");
    logger.warn("storage meter day not written (kept on the volume)", {
      volume_id,
      err: `${err}`.slice(0, 300),
    });
    await client.query(
      `UPDATE compute_cloud_volumes
          SET meter_pending=COALESCE(meter_pending, '{}'::jsonb) ||
            jsonb_build_object(${TODAY}::text, jsonb_build_object(
              'max', GREATEST($2::bigint,
                COALESCE((meter_pending -> (${TODAY}::text) ->> 'max')::bigint, 0)),
              'closing', $3::bigint,
              'measured', COALESCE($4::bigint,
                (meter_pending -> (${TODAY}::text) ->> 'measured')::bigint)))
        WHERE id=$1`,
      [volume_id, Math.max(before, after), after, measured],
    );
  }
}

/** Run `fn` in a transaction. */
export async function inTransaction<T>(
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** The rollover: each volume gets its rows through today (a deleting one
 * through the day its deletion was requested), and pending events are
 * written. Volumes furthest behind first, each in its own transaction, so
 * one failure doesn't stop the others. Returns how many were brought up to
 * date. */
export async function rollMeterDays({
  limit = 500,
}: { limit?: number } = {}): Promise<number> {
  const { rows } = await getPool().query(
    `SELECT v.id
       FROM compute_cloud_volumes v
       LEFT JOIN LATERAL (
         SELECT day, COALESCE(closing_bytes, measured_bytes, max_bytes) AS closing
           FROM compute_cloud_volume_storage_days
          WHERE volume_id=v.id ORDER BY day DESC LIMIT 1) l ON true
      WHERE v.state <> 'new'
        AND (v.meter_pending IS NOT NULL
             OR (l.day IS NOT NULL AND l.closing > 0
                 AND l.day < CASE WHEN v.state='deleting'
                   THEN LEAST(${TODAY}, ${utcDay("COALESCE(v.delete_requested_at, NOW())")})
                   ELSE ${TODAY} END)
             OR (l.day IS NULL AND v.state <> 'deleting'
                 AND ${VOLUME_ESTIMATE_SQL.replace(/stored_bytes|pushed_bytes_since_measured/g, (c) => `v.${c}`)} > 0))
      ORDER BY l.day NULLS FIRST, v.id
      LIMIT $1`,
    [limit],
  );
  let done = 0;
  for (const { id } of rows) {
    try {
      await inTransaction(async (client) => {
        const { rows: vols } = await client.query(
          `SELECT state, ${VOLUME_ESTIMATE_SQL} AS estimate,
                  ${utcDay("COALESCE(delete_requested_at, NOW())")}::text AS delete_day
             FROM compute_cloud_volumes WHERE id=$1 FOR UPDATE`,
          [id],
        );
        const v = vols[0];
        if (!v) return;
        await flushPending(client, id);
        const through =
          v.state === "deleting"
            ? `LEAST(${TODAY}, '${v.delete_day}'::date)`
            : TODAY;
        await fillGap(client, id, through);
        if (v.state !== "deleting") {
          // a volume never metered (e.g. saved before the meter existed)
          const { rowCount } = await client.query(
            `SELECT 1 FROM compute_cloud_volume_storage_days
              WHERE volume_id=$1 LIMIT 1`,
            [id],
          );
          if (!rowCount) {
            await writeDay(client, id, TODAY, {
              max: bytes(v.estimate),
              closing: bytes(v.estimate),
            });
          }
        }
      });
      done += 1;
    } catch (err) {
      logger.warn("storage meter rollover failed for a volume (retried)", {
        volume_id: id,
        err: `${err}`.slice(0, 300),
      });
    }
  }
  return done;
}

/** A save or retention run is changing the volume's objects: registered
 * until `endMeterWriter` (or `ms` from now, if the process dies). */
export async function startMeterWriter(
  volume_id: string,
  kind: "push" | "retention",
  ms: number,
): Promise<string | undefined> {
  const writer_id = randomUUID();
  try {
    await getPool().query(
      `INSERT INTO compute_cloud_volume_meter_writers
         (volume_id, writer_id, kind, started_at, until)
       VALUES ($1, $2, $3, NOW(), NOW() + ($4::int * interval '1 millisecond'))`,
      [volume_id, writer_id, kind, Math.round(ms)],
    );
    return writer_id;
  } catch (err) {
    // the save goes on; a measurement meanwhile is still rejected by the
    // generation the save's record bumps (only an upload in flight while a
    // measurement finishes could then be counted twice, until the next)
    logger.warn("storage meter writer not registered", {
      volume_id,
      kind,
      err: `${err}`.slice(0, 200),
    });
    return undefined;
  }
}

export async function endMeterWriter(
  volume_id: string,
  writer_id: string | undefined,
): Promise<void> {
  if (!writer_id) return;
  await getPool()
    .query(
      `DELETE FROM compute_cloud_volume_meter_writers
        WHERE volume_id=$1 AND writer_id=$2`,
      [volume_id, writer_id],
    )
    .catch((err) =>
      logger.warn("storage meter writer not removed (it expires)", {
        volume_id,
        err: `${err}`.slice(0, 200),
      }),
    );
}

/** Writers that expired (their process died) are removed. */
export async function pruneMeterWriters(): Promise<number> {
  const { rowCount } = await getPool().query(
    `DELETE FROM compute_cloud_volume_meter_writers WHERE until < NOW()`,
  );
  return rowCount ?? 0;
}

export interface StorageMeterStatus {
  /** live volumes (not new, not being deleted) */
  live: number;
  /** live volumes past their next measurement by over an hour */
  overdue: number;
  /** how long the most overdue one has waited (ms) */
  oldest_overdue_ms: number | null;
  /** live volumes whose last measurement failed */
  failing: number;
  /** volumes with day events not yet written */
  pending: number;
  /** live volumes metered before yesterday without a row for yesterday
   * (whose last size wasn't 0) */
  uncovered: number;
}

/** For the health report: whether every volume is measured and has its
 * day rows. */
export async function storageMeterStatus(): Promise<StorageMeterStatus> {
  const { rows } = await getPool().query(
    `WITH live AS (
       SELECT v.* FROM compute_cloud_volumes v
        WHERE v.state NOT IN ('new', 'deleting'))
     SELECT
       (SELECT COUNT(*)::int FROM live) AS live,
       (SELECT COUNT(*)::int FROM live
         WHERE measure_next_at < NOW() - interval '1 hour') AS overdue,
       (SELECT EXTRACT(EPOCH FROM NOW() - MIN(measure_next_at)) * 1000
          FROM live WHERE measure_next_at < NOW() - interval '1 hour')
         AS oldest_overdue_ms,
       (SELECT COUNT(*)::int FROM live WHERE measure_failures > 0) AS failing,
       (SELECT COUNT(*)::int FROM compute_cloud_volumes
         WHERE meter_pending IS NOT NULL) AS pending,
       (SELECT COUNT(*)::int FROM live v
         WHERE EXISTS (
                 SELECT 1 FROM compute_cloud_volume_storage_days d
                  WHERE d.volume_id=v.id
                    AND d.day < (NOW() AT TIME ZONE 'UTC')::date - 1)
           AND NOT EXISTS (
                 SELECT 1 FROM compute_cloud_volume_storage_days d
                  WHERE d.volume_id=v.id
                    AND d.day = (NOW() AT TIME ZONE 'UTC')::date - 1)
           AND COALESCE((
                 SELECT COALESCE(closing_bytes, max_bytes)
                   FROM compute_cloud_volume_storage_days d
                  WHERE d.volume_id=v.id
                  ORDER BY day DESC LIMIT 1), 0) > 0) AS uncovered`,
  );
  const r = rows[0];
  return {
    live: r.live,
    overdue: r.overdue,
    oldest_overdue_ms:
      r.oldest_overdue_ms == null
        ? null
        : Math.round(Number(r.oldest_overdue_ms)),
    failing: r.failing,
    pending: r.pending,
    uncovered: r.uncovered,
  };
}

/** The meter's health line, and whether it is a warning: a volume not
 * measured for a day past its time, a missing day row, or day events not
 * written. */
export function storageMeterHealth(s: StorageMeterStatus): {
  warning: boolean;
  detail: string;
} {
  const hours = (ms: number) => `${Math.round(ms / 3600_000)} h`;
  const parts = [`${s.live} live volumes`];
  if (s.overdue) {
    parts.push(
      `${s.overdue} overdue for a measurement (oldest ${hours(s.oldest_overdue_ms ?? 0)})`,
    );
  }
  if (s.failing) parts.push(`${s.failing} whose last measurement failed`);
  if (s.uncovered) parts.push(`${s.uncovered} without yesterday's row`);
  if (s.pending) parts.push(`${s.pending} with day events not yet written`);
  const warning =
    (s.oldest_overdue_ms ?? 0) > 24 * 3600_000 ||
    s.uncovered > 0 ||
    s.pending > 0;
  return { warning, detail: `Storage meter: ${parts.join("; ")}.` };
}
