/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The storage meter: once each UTC day it measures every saved cloud /home in R2 and
// records what the next day costs (compute_cloud_volume_storage_days). It buys
// nothing: see storage-billing.ts.
//
// - A day's record is written before that day begins, and never changed. So neither
//   a new size nor a new price changes anything for time that has passed.
// - Without a price (storage-price.ts) sizes are measured, but no day is recorded.
// - A day without a record isn't billed. No size is ever assumed: a volume that
//   couldn't be measured keeps its last size, with the time of it, is tried again
//   after an hour, and alerts.
// - Several workers may run at once. The first one that measured a volume writes the
//   record.
// - The bay that owns the VM owns the volume and its meter.

import getLogger from "@cocalc/backend/logger";
import getPool from "@cocalc/database/pool";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import {
  conditionAlert,
  conditionCleared,
} from "@cocalc/server/hosts/condition-alert";
import { sanitizeSbCloudText } from "./sb-cloud";
import { measureVolumeInR2, type MeasuredVolume } from "./storage-listing";
import { getCloudHomeUsdPerGbMonth } from "./storage-price";
import { billedSize, DAY_MS, dayOf } from "./storage-rule";

const logger = getLogger("server:compute:cloud-home:storage-meter");

/** Measuring one volume may take this long. */
const MEASURE_MS = 5 * 60_000;
/** Another worker, or the next try, may measure it only after this. */
const CLAIM_MS = 60 * 60_000;
/** After 12 hours of failures: a volume is measured at the same time each day. */
const ALERT_AFTER_MS = 36 * 60 * 60_000;
export const METER_ALERT_SUBJECT = "Cloud /home storage isn't metered";
/** So close to midnight, the day that begins counts as begun. */
const MIDNIGHT_MARGIN_MS = 60_000;

interface Claim extends MeasuredVolume {
  pushed_bytes: string;
}

/** It has been saved, and isn't being deleted. */
const MEASURED = `state NOT IN ('new', 'deleting') AND head_generation IS NOT NULL
  AND owning_bay_id=$1`;

async function claimNext(): Promise<Claim | undefined> {
  const { rows } = await getPool().query(
    `UPDATE compute_cloud_volumes
        SET measure_next_at=NOW() + $2 * interval '1 millisecond'
      WHERE id=(SELECT id FROM compute_cloud_volumes
                 WHERE ${MEASURED}
                   AND (measure_next_at IS NULL OR measure_next_at <= NOW())
                 ORDER BY measure_next_at NULLS FIRST, id
                 LIMIT 1 FOR UPDATE SKIP LOCKED)
      RETURNING id, vm_id, role, bucket,
                COALESCE(pushed_bytes_since_measured, 0) AS pushed_bytes`,
    [getConfiguredBayId(), CLAIM_MS],
  );
  return rows[0];
}

async function record(volume: Claim, bytes: number): Promise<void> {
  const usd_per_gb_month = await getCloudHomeUsdPerGbMonth();
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      `SELECT owner_account_id, clock_timestamp() AS now
         FROM compute_cloud_volumes
        WHERE id=$1 AND state <> 'deleting' FOR UPDATE`,
      [volume.id],
    );
    if (!rows[0]) throw new Error("the volume was deleted meanwhile");
    const { owner_account_id, now } = rows[0];
    const day = dayOf(Number(now) + MIDNIGHT_MARGIN_MS) + 1;
    const { rows: records } = await client.query(
      `SELECT day - DATE '1970-01-01' AS day, billed_bytes
         FROM compute_cloud_volume_storage_days
        WHERE volume_id=$1 ORDER BY day DESC LIMIT 1`,
      [volume.id],
    );
    const last = records[0] && {
      day: records[0].day,
      billed: Number(records[0].billed_bytes),
    };
    if (usd_per_gb_month && (!last || last.day < day)) {
      await client.query(
        `INSERT INTO compute_cloud_volume_storage_days
           (volume_id, day, owner_account_id, measured_bytes, measured_at,
            billed_bytes, usd_per_gb_month)
         VALUES ($1, DATE '1970-01-01' + $2::int, $3, $4, $5, $6, $7)`,
        [
          volume.id,
          day,
          owner_account_id,
          bytes,
          now,
          billedSize(last, day, bytes),
          usd_per_gb_month,
        ],
      );
    }
    // the next one: on that day, at the volume's own time in its first half
    const next =
      day * DAY_MS + (parseInt(volume.id.slice(0, 6), 16) % 43_200) * 1000;
    await client.query(
      `UPDATE compute_cloud_volumes
          SET stored_bytes=$2, stored_bytes_at=$3, measure_next_at=$4,
              -- (a save confirmed meanwhile may be in it or not: it stays)
              pushed_bytes_since_measured=
                GREATEST(0, pushed_bytes_since_measured - $5::bigint),
              measure_error=NULL
        WHERE id=$1`,
      [volume.id, bytes, now, new Date(next), volume.pushed_bytes],
    );
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

type Measure = typeof measureVolumeInR2;

/** A request that hangs is left alone, and its result ignored. */
async function measureInTime(
  measure: Measure,
  volume: Claim,
  ms: number,
): Promise<number> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const bytes = await Promise.race([
    measure(volume, controller.signal),
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error("measuring took too long"));
      }, ms);
    }),
  ]).finally(() => clearTimeout(timer));
  // (it was saved, so this is no empty volume: something else is wrong)
  if (!Number.isSafeInteger(bytes) || bytes <= 0) {
    throw new Error("the volume has no objects in storage");
  }
  return bytes;
}

export type MeterResult = { id: string } & (
  | { bytes: number }
  | { error: string }
);

/** Measures the volumes that are due, the longest overdue first, one after the
 * other. None is begun after `budget_ms`. For a maintenance task of every bay,
 * several times an hour. */
export async function runCloudStorageMeter({
  budget_ms = 5 * 60_000,
  measure = measureVolumeInR2,
  measure_ms = MEASURE_MS,
}: {
  budget_ms?: number;
  measure?: Measure;
  measure_ms?: number;
} = {}): Promise<MeterResult[]> {
  const stopAt = Date.now() + budget_ms;
  const done: MeterResult[] = [];
  while (Date.now() < stopAt) {
    const volume = await claimNext();
    if (!volume) break;
    const { id } = volume;
    try {
      const bytes = await measureInTime(measure, volume, measure_ms);
      await record(volume, bytes);
      done.push({ id, bytes });
    } catch (err) {
      const error = sanitizeSbCloudText(
        `${(err as Error)?.message ?? err}`,
      ).slice(0, 500);
      logger.warn("cloud /home: a volume could not be measured", { id, error });
      await getPool().query(
        "UPDATE compute_cloud_volumes SET measure_error=$2 WHERE id=$1",
        [id, error],
      );
      done.push({ id, error });
    }
  }
  return done;
}

/** Alerts while this bay has saved volumes and there is no price, or while one of them
 * has no recent size. A task of its own, so that a meter that hangs or doesn't run is
 * noticed too. Throws if nobody can be told. Returns how many volumes it is about. */
export async function alertUnmeteredCloudVolumes(): Promise<number> {
  const price = await getCloudHomeUsdPerGbMonth();
  const { rows } = await getPool().query<{ id: string }>(
    // (one that was never measured counts once it was tried)
    `SELECT id FROM compute_cloud_volumes
      WHERE ${MEASURED} AND ($3 OR (measure_next_at IS NOT NULL
        AND COALESCE(stored_bytes_at, created_at)
            < NOW() - $2 * interval '1 millisecond'))
      ORDER BY id`,
    [getConfiguredBayId(), ALERT_AFTER_MS, !price],
  );
  if (!rows.length) {
    await conditionCleared(METER_ALERT_SUBJECT);
    return 0;
  }
  await conditionAlert({
    subject: METER_ALERT_SUBJECT,
    body: [
      price
        ? `${rows.length} cloud /home volume(s) have no recent size.`
        : `There are ${rows.length} cloud /home volume(s), but the site setting managed_vm_home_usd_per_gb_month has no valid price.`,
      "A day that isn't recorded on the day before isn't billed, and never will be.",
      "",
      ...rows.slice(0, 20).map(({ id }) => `- ${id}`),
      "",
      "See measure_error and stored_bytes_at in compute_cloud_volumes.",
    ].join("\n"),
    reminderMinutes: 24 * 60,
    required: true,
  });
  return rows.length;
}
