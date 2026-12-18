/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The storage meter for cloud /home (William, Dec 18 2026: $0.05 per
// GB-month, on each day's maximum stored size, history included).
//
// - Measured: once a day the hub lists each volume's objects in R2 (its
//   two prefixes, vols/<id>/ and lock/vols/<id>/, with a read-only
//   credential minted for exactly those, reason "measure") and sums their
//   sizes. That is the exact stored size, whatever retention did, including
//   objects under the 7-day lock.
// - Between measurements, each save raises the day's maximum by what it
//   added (recordStorageEstimate), so filling a volume and emptying it
//   before the next measurement is still metered.
// - Each volume's maximum per UTC day is kept in
//   compute_cloud_volume_storage_days: the meter that billing reads.

import getLogger from "@cocalc/backend/logger";
import { scanR2Objects, type R2ObjectStoreAuth } from "@cocalc/backend/r2";
import getPool from "@cocalc/database/pool";
import { getCloudHomeConfig } from "./config";
import {
  cloudVolumePrefixes,
  mintCloudVolumeCredentials,
  retireCloudVolumeCredentials,
} from "./credentials";
import type { CloudVolumeRole } from "./sb-cloud";

const logger = getLogger("server:compute:cloud-home:storage");

/** A volume is measured again after this long. */
export const STORAGE_MEASURE_INTERVAL_MS = 23 * 60 * 60_000;

export interface MeasuredVolume {
  id: string;
  bucket: string;
  role: CloudVolumeRole;
  vm_id: string | null;
  owner_account_id: string;
}

/** The size of a volume's objects in bytes (replaceable in tests). */
export type VolumeSizer = (volume: MeasuredVolume) => Promise<number>;

/** List the volume's two prefixes in R2 and sum the object sizes. */
export const sizeVolumeInR2: VolumeSizer = async (volume) => {
  const config = await getCloudHomeConfig();
  if (!config) throw new Error("cloud /home isn't configured");
  const vm_id = volume.vm_id ?? "";
  const creds = await mintCloudVolumeCredentials({
    r2: config.r2,
    bucket: volume.bucket,
    volume_id: volume.id,
    role: volume.role,
    vm_id,
    reason: "measure",
    permission: "object-read-only",
    ttl_seconds: 15 * 60,
  });
  const auth: R2ObjectStoreAuth = {
    endpoint: `https://${config.r2.account_id}.r2.cloudflarestorage.com`,
    accessKey: creds.access_key_id,
    secretKey: creds.secret_access_key,
    sessionToken: creds.session_token,
    bucket: volume.bucket,
    region: "auto",
  };
  try {
    let total = 0;
    for (const prefix of cloudVolumePrefixes(volume.id)) {
      const { totalSize } = await scanR2Objects({
        auth,
        prefix,
        onPage: () => undefined,
      });
      total += totalSize;
    }
    return total;
  } finally {
    await retireCloudVolumeCredentials({
      credentials: creds,
      parent_access_key_id: config.r2.parent_access_key_id,
      bucket: volume.bucket,
      volume_id: volume.id,
      role: volume.role,
      vm_id,
      reason: "measure",
      permission: "object-read-only",
    }).catch((err) =>
      logger.warn("measure credential not retired", {
        volume_id: volume.id,
        err: `${err}`.slice(0, 200),
      }),
    );
  }
};

/** Raise a volume's maximum for today to at least `bytes`. */
async function raiseDay(
  volume: { id: string; owner_account_id: string; vm_id: string | null },
  bytes: number,
  measured?: number,
): Promise<void> {
  await getPool().query(
    `INSERT INTO compute_cloud_volume_storage_days
       (volume_id, day, owner_account_id, vm_id, max_bytes, measured_bytes,
        updated_at)
     VALUES ($1, (NOW() AT TIME ZONE 'UTC')::date, $2, $3, $4, $5, NOW())
     ON CONFLICT (volume_id, day) DO UPDATE SET
       max_bytes=GREATEST(compute_cloud_volume_storage_days.max_bytes,
                          EXCLUDED.max_bytes),
       measured_bytes=COALESCE(EXCLUDED.measured_bytes,
                               compute_cloud_volume_storage_days.measured_bytes),
       owner_account_id=EXCLUDED.owner_account_id,
       vm_id=COALESCE(EXCLUDED.vm_id, compute_cloud_volume_storage_days.vm_id),
       updated_at=NOW()`,
    [
      volume.id,
      volume.owner_account_id,
      volume.vm_id,
      Math.max(0, Math.round(bytes)),
      measured == null ? null : Math.max(0, Math.round(measured)),
    ],
  );
}

/** After a save: today's maximum is at least the estimate (the last
 * measurement plus what saves added since). Never throws: metering must not
 * fail a save. */
export async function recordStorageEstimate(volume_id: string): Promise<void> {
  try {
    const { rows } = await getPool().query(
      `SELECT id, owner_account_id,
              COALESCE(vm_id, detached_from_vm_id) AS vm_id,
              COALESCE(stored_bytes, 0) + COALESCE(pushed_bytes_since_measured, 0)
                AS estimate
         FROM compute_cloud_volumes WHERE id=$1 AND state <> 'deleting'`,
      [volume_id],
    );
    if (rows[0]) await raiseDay(rows[0], Number(rows[0].estimate));
  } catch (err) {
    logger.warn("storage estimate not recorded", {
      volume_id,
      err: `${err}`.slice(0, 200),
    });
  }
}

/** One pass: measure the volumes due (not measured for a day; never a
 * deleting one: its key is gone and it isn't billed), oldest first.
 * Records the exact size on the volume (stored_bytes) and today's maximum.
 * Returns the volumes measured. */
export async function measureCloudVolumeStorage({
  sizer = sizeVolumeInR2,
  limit = 20,
}: { sizer?: VolumeSizer; limit?: number } = {}): Promise<
  { id: string; bytes: number }[]
> {
  const { rows } = await getPool().query(
    `SELECT id, bucket, role, owner_account_id,
            COALESCE(vm_id, detached_from_vm_id) AS vm_id,
            COALESCE(pushed_bytes_since_measured, 0) AS pushed_before
       FROM compute_cloud_volumes
      WHERE state NOT IN ('deleting', 'new')
        AND (stored_bytes_at IS NULL
             OR stored_bytes_at < NOW() - ($2::int * interval '1 millisecond'))
      ORDER BY stored_bytes_at NULLS FIRST, id
      LIMIT $1`,
    [limit, STORAGE_MEASURE_INTERVAL_MS],
  );
  const measured: { id: string; bytes: number }[] = [];
  for (const row of rows) {
    let bytes: number;
    try {
      bytes = await sizer(row);
    } catch (err) {
      logger.warn("cloud /home storage not measured (retried next pass)", {
        volume_id: row.id,
        err: `${err}`.slice(0, 300),
      });
      continue;
    }
    // what saves added while listing stays counted until the next one
    await getPool().query(
      `UPDATE compute_cloud_volumes
          SET stored_bytes=$2, stored_bytes_at=NOW(),
              pushed_bytes_since_measured=
                GREATEST(0, COALESCE(pushed_bytes_since_measured, 0) - $3)
        WHERE id=$1 AND state <> 'deleting'`,
      [row.id, bytes, Number(row.pushed_before)],
    );
    await raiseDay(row, bytes, bytes);
    measured.push({ id: row.id, bytes });
  }
  return measured;
}
