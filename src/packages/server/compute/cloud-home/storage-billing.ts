/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// What a volume's storage costs in an interval of time, for the code that charges for
// it. It only reads what the meter recorded (storage-meter.ts).

import getPool from "@cocalc/database/pool";
import { cloudHomeUsdPerHour } from "@cocalc/util/consts/cloud-home-price";
import { moneyToDbString } from "@cocalc/util/money";
import { DAY_MS, dayOf } from "./storage-rule";

export interface StorageSegment {
  from: Date;
  to: Date;
  billed_bytes: number;
  usd_per_gb_month: string;
  /** for billed_bytes */
  usd_per_hour: string;
}

/** The billed size and price of a volume in [from, to), as far as it has passed. In
 * order; neighbours differ in size or price, so each can be one purchase. Time that
 * isn't in any of them must not be charged, now or later:
 * - before the volume's charge_from, or without one;
 * - days without a record, because it wasn't measured the day before;
 * - after its deletion was requested;
 * - after its VM was deleted: nothing can attach a /home that stayed.
 * Whether the VM runs makes no difference. Asking again gives the same answer.
 * Throws if there is no such volume. */
export async function getCloudVolumeStorageBilling({
  volume_id,
  from,
  to,
}: {
  volume_id: string;
  from: Date;
  to: Date;
}): Promise<StorageSegment[]> {
  if (!(Number(from) <= Number(to))) throw new Error("invalid interval");
  const { rows } = await getPool().query(
    // (without a VM's row, nothing says until when the VM existed)
    `SELECT v.charge_from, vm.id IS NULL AND v.detached_at IS NULL AS unknown,
            LEAST(NOW(), v.delete_requested_at, v.detached_at, vm.deleted_at)
              AS ends
       FROM compute_cloud_volumes v LEFT JOIN compute_vms vm ON vm.id=v.vm_id
      WHERE v.id=$1`,
    [volume_id],
  );
  const volume = rows[0];
  if (!volume) throw new Error("no such cloud volume");
  if (!volume.charge_from || volume.unknown) return [];
  const start = Math.max(Number(from), Number(volume.charge_from));
  const end = Math.min(Number(to), Number(volume.ends));
  const { rows: days } = await getPool().query(
    `SELECT day - DATE '1970-01-01' AS day, billed_bytes, usd_per_gb_month
       FROM compute_cloud_volume_storage_days
      WHERE volume_id=$1 AND day - DATE '1970-01-01' BETWEEN $2 AND $3
      ORDER BY day`,
    [volume_id, dayOf(start), dayOf(end)],
  );
  const segments: StorageSegment[] = [];
  for (const { day, ...record } of days) {
    const time = {
      from: new Date(Math.max(start, day * DAY_MS)),
      to: new Date(Math.min(end, (day + 1) * DAY_MS)),
    };
    if (time.from >= time.to) continue;
    const billed_bytes = Number(record.billed_bytes);
    const usd_per_gb_month = moneyToDbString(record.usd_per_gb_month);
    const last = segments[segments.length - 1];
    if (
      last?.billed_bytes === billed_bytes &&
      last.usd_per_gb_month === usd_per_gb_month &&
      Number(last.to) === Number(time.from)
    ) {
      last.to = time.to;
      continue;
    }
    segments.push({
      ...time,
      billed_bytes,
      usd_per_gb_month,
      usd_per_hour: cloudHomeUsdPerHour(billed_bytes, usd_per_gb_month),
    });
  }
  return segments;
}
