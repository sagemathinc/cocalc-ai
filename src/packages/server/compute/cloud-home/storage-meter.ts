/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The storage meter: once each UTC day it measures every saved cloud /home in R2 and
// records what the next day costs (compute_cloud_volume_storage_days). It buys
// nothing: see storage-billing.ts.
//
// - A day's record is written before that day begins, and never changed. So neither
//   a new size nor a new price changes anything for time that has passed. Only the day
//   of the first measurement gets its record then, and is billed from that time on
//   (charge_from). A second one, before that day ends, records the next day.
// - Without a price (storage-price.ts) sizes are measured, but no day is recorded.
// - A day without a record isn't billed. No size is ever assumed: a volume that
//   couldn't be measured keeps its last size, with the time of it, is tried again
//   after an hour, and alerts.
// - Several workers may run at once. Each claims a volume, and writes only while the
//   claim is its own: one that was taken for dead changes nothing any more.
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
export const NO_PRICE_SUBJECT = "Cloud /home storage has no price";
export const NO_SIZE_SUBJECT = "Cloud /home storage isn't measured";
/** A new volume is measured again on its first day, for the second one: this long before
 * midnight, spread over some time, and early enough for one more try (CLAIM_MS). */
const SECOND_MEASURE_MS = 2 * 60 * 60_000;
const SECOND_MEASURE_SPREAD_MS = 45 * 60_000;
/** So close to midnight, the day that begins counts as begun. */
const MIDNIGHT_MARGIN_MS = 60_000;

interface Claim extends MeasuredVolume {
  /** measure_next_at as this worker set it, to the microsecond: nobody else has
   * claimed or measured the volume since, as long as it is that */
  claim: string;
  pushed_bytes: string;
}

/** It has been saved, and isn't being deleted. */
const MEASURED = `state NOT IN ('new', 'deleting') AND head_generation IS NOT NULL
  AND owning_bay_id=$1`;
/** After 12 hours of failures: a volume is measured at the same time each day. */
const NO_SIZE = `COALESCE(stored_bytes_at, first_saved_at) < NOW() - interval '36 hours'`;

async function claimNext(): Promise<Claim | undefined> {
  const { rows } = await getPool().query(
    `UPDATE compute_cloud_volumes
        SET measure_next_at=NOW() + $2 * interval '1 millisecond'
      WHERE id=(SELECT id FROM compute_cloud_volumes
                 WHERE ${MEASURED}
                   AND (measure_next_at IS NULL OR measure_next_at <= NOW())
                 ORDER BY measure_next_at NULLS FIRST, id
                 LIMIT 1 FOR UPDATE SKIP LOCKED)
      RETURNING id, vm_id, role, bucket, measure_next_at::text AS claim,
                COALESCE(pushed_bytes_since_measured, 0) AS pushed_bytes`,
    [getConfiguredBayId(), CLAIM_MS],
  );
  return rows[0];
}

const OWN = "id=$1 AND measure_next_at::text=$2";

async function record(volume: Claim, bytes: number): Promise<void> {
  const usd_per_gb_month = await getCloudHomeUsdPerGbMonth();
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      `SELECT owner_account_id FROM compute_cloud_volumes
        WHERE ${OWN} AND state <> 'deleting' FOR UPDATE`,
      [volume.id, volume.claim],
    );
    if (!rows[0]) {
      throw new Error("the volume was deleted, or measured by another worker");
    }
    const { owner_account_id } = rows[0];
    // (asked with the lock held: waiting for it can take until after midnight)
    const { now } = (
      await client.query<{ now: Date }>("SELECT clock_timestamp() AS now")
    ).rows[0];
    const today = dayOf(Number(now) + MIDNIGHT_MARGIN_MS);
    const { rows: records } = await client.query(
      `SELECT day - DATE '1970-01-01' AS day, billed_bytes
         FROM compute_cloud_volume_storage_days
        WHERE volume_id=$1 ORDER BY day DESC LIMIT 1`,
      [volume.id],
    );
    let last = records[0] && {
      day: records[0].day,
      billed: Number(records[0].billed_bytes),
    };
    // (its first files may be only a part of what comes on that day)
    const again = (today + 1) * DAY_MS - SECOND_MEASURE_MS;
    const once = !last && Number(now) < again;
    const days = last ? [today + 1] : once ? [today] : [today, today + 1];
    for (const day of days) {
      if (!usd_per_gb_month || (last && last.day >= day)) continue;
      const billed = billedSize(last, day, bytes);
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
          billed,
          usd_per_gb_month,
        ],
      );
      last = { day, billed };
    }
    // the next one: tomorrow, at the volume's own time in the first half of the day
    const own = parseInt(volume.id.slice(0, 6), 16);
    const next = once
      ? again + (own % SECOND_MEASURE_SPREAD_MS)
      : (today + 1) * DAY_MS + (own % 43_200) * 1000;
    await client.query(
      `UPDATE compute_cloud_volumes
          SET charge_from=CASE WHEN $6 THEN COALESCE(charge_from, $3) ELSE charge_from END,
              stored_bytes=$2, stored_bytes_at=$3, measure_next_at=$4,
              -- (a save confirmed meanwhile may be in it or not: it stays)
              pushed_bytes_since_measured=
                GREATEST(0, pushed_bytes_since_measured - $5::bigint),
              measure_error=NULL
        WHERE id=$1`,
      [
        volume.id,
        bytes,
        now,
        new Date(next),
        volume.pushed_bytes,
        !!usd_per_gb_month,
      ],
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
    const { id, claim } = volume;
    if (Date.now() >= stopAt) {
      // (claiming it took so long: for the next pass)
      await getPool().query(
        `UPDATE compute_cloud_volumes SET measure_next_at=NOW() WHERE ${OWN}`,
        [id, claim],
      );
      break;
    }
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
        `UPDATE compute_cloud_volumes SET measure_error=$3 WHERE ${OWN}`,
        [id, claim, error],
      );
      done.push({ id, error });
    }
  }
  return done;
}

/** Alerts while this bay has saved volumes and there is no price, and while one of them
 * has no recent size: two alerts, each at most once a day while it lasts. A task of its
 * own, so that a meter that hangs or doesn't run is noticed too. Throws if nobody can be
 * told. Returns how many volumes each is about. */
export async function alertUnmeteredCloudVolumes(): Promise<{
  no_price: number;
  no_size: number;
}> {
  const bay = getConfiguredBayId();
  const { rows } = await getPool().query<{ saved: number; no_size: number }>(
    `SELECT COUNT(*)::int AS saved, (COUNT(*) FILTER (WHERE ${NO_SIZE}))::int AS no_size
       FROM compute_cloud_volumes WHERE ${MEASURED}`,
    [bay],
  );
  const no_size = rows[0].no_size;
  const no_price = (await getCloudHomeUsdPerGbMonth()) ? 0 : rows[0].saved;
  // (the texts name no volumes and no numbers: conditionAlert repeats a text that has
  // changed at once, and the volumes become overdue one after the other)
  await alertWhile(
    no_price > 0,
    NO_PRICE_SUBJECT,
    "There are saved cloud /home volumes, but the site setting managed_vm_home_usd_per_gb_month has no valid price.",
  );
  await alertWhile(
    no_size > 0,
    NO_SIZE_SUBJECT,
    `There are cloud /home volumes without a recent size. On the database of bay ${bay}, with why:

    SELECT id, stored_bytes_at, measure_error FROM compute_cloud_volumes
     WHERE ${MEASURED.replace("$1", `'${bay}'`)}
       AND ${NO_SIZE};`,
  );
  return { no_price, no_size };
}

async function alertWhile(
  active: boolean,
  subject: string,
  body: string,
): Promise<void> {
  if (!active) return await conditionCleared(subject);
  await conditionAlert({
    subject,
    body: `${body}

A day that isn't recorded on the day before isn't billed, and never will be.`,
    reminderMinutes: 24 * 60,
    required: true,
  });
}
