/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The storage meter's measurements (see docs: The storage meter; the
// ledger is meter.ts). Once each UTC day the hub lists each volume's
// objects in R2 (its two prefixes, vols/<id>/ and lock/vols/<id>/, with a
// read-only credential minted for exactly those, reason "measure") and sums
// their sizes: the exact stored size, whatever retention did, including
// objects under the 7-day lock. It corrects the estimate (the last
// measurement plus what saves added since) and is a meter event.
//
// - A measurement is claimed (a token and an expiry) so one worker
//   measures a volume at a time; a result whose claim was lost is dropped.
// - It is accepted only if nothing changed the volume's objects while it
//   listed: no save or retention run was registered (meter.ts writers) and
//   the volume's meter_generation (bumped by every recorded change) is the
//   one claimed. Otherwise it is retried soon: the listing may or may not
//   have seen the change, so it would count it twice or miss it.
// - Accepting it (the volume's state, the estimate's reset and the day's
//   row) is one transaction, and only for a volume still live.
// - Each volume has its own next attempt (measure_next_at): daily after a
//   success, backing off after failures, so failing volumes don't hold up
//   the others; each listing has a deadline.

import getLogger from "@cocalc/backend/logger";
import { scanR2Objects, type R2ObjectStoreAuth } from "@cocalc/backend/r2";
import getPool from "@cocalc/database/pool";
import { getCloudHomeConfig } from "./config";
import {
  cloudVolumePrefixes,
  mintCloudVolumeCredentials,
  retireCloudVolumeCredentials,
} from "./credentials";
import {
  inTransaction,
  pruneMeterWriters,
  recordMeterEvent,
  rollMeterDays,
  VOLUME_ESTIMATE_SQL,
} from "./meter";
import type { CloudVolumeRole } from "./sb-cloud";

const logger = getLogger("server:compute:cloud-home:storage");

/** A listing is abandoned after this long (and retried later). */
export const STORAGE_LISTING_DEADLINE_MS = 5 * 60_000;
/** A claim expires after this long (another worker may then measure). */
const CLAIM_MS = STORAGE_LISTING_DEADLINE_MS + 5 * 60_000;
/** After a measurement rejected because the volume changed meanwhile. */
const CHANGED_RETRY_MS = 15 * 60_000;
/** After a failure: 10 minutes, doubling up to 6 hours. */
const FAILURE_RETRY_MS = 10 * 60_000;
const FAILURE_RETRY_MAX_MS = 6 * 60 * 60_000;
/** One pass stops claiming after this long (the worker runs one every 10
 * minutes). */
export const STORAGE_PASS_BUDGET_MS = 8 * 60_000;

export interface MeasuredVolume {
  id: string;
  bucket: string;
  role: CloudVolumeRole;
  vm_id: string | null;
  owner_account_id: string;
}

/** The size of a volume's objects in bytes (replaceable in tests); throws
 * once `deadline` (ms since the epoch) has passed. */
export type VolumeSizer = (
  volume: MeasuredVolume,
  opts: { deadline: number },
) => Promise<number>;

/** List the volume's two prefixes in R2 and sum the object sizes. */
export const sizeVolumeInR2: VolumeSizer = async (volume, { deadline }) => {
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
    ttl_seconds: Math.ceil(CLAIM_MS / 1000),
  });
  const auth: R2ObjectStoreAuth = {
    endpoint: `https://${config.r2.account_id}.r2.cloudflarestorage.com`,
    accessKey: creds.access_key_id,
    secretKey: creds.secret_access_key,
    sessionToken: creds.session_token,
    bucket: volume.bucket,
    region: "auto",
  };
  const checkDeadline = () => {
    if (Date.now() > deadline) {
      throw new Error("the listing took too long (retried later)");
    }
  };
  try {
    let total = 0;
    for (const prefix of cloudVolumePrefixes(volume.id)) {
      checkDeadline();
      const { totalSize } = await scanR2Objects({
        auth,
        prefix,
        // checked after every page of the listing
        onPage: checkDeadline,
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

interface Claim extends MeasuredVolume {
  claim: string;
  generation: string;
  failures: number;
}

/** Claim volumes due for a measurement: live, not claimed by a live claim,
 * no save or retention run registered. Most overdue first. */
async function claimDue(limit: number): Promise<Claim[]> {
  const { rows } = await getPool().query(
    `UPDATE compute_cloud_volumes v
        SET measure_claim=gen_random_uuid(),
            measure_claimed_until=NOW() + ($2::int * interval '1 millisecond')
      WHERE v.id IN (
        SELECT id FROM compute_cloud_volumes c
         WHERE c.state NOT IN ('deleting', 'new')
           AND COALESCE(c.measure_next_at, '-infinity') <= NOW()
           AND (c.measure_claimed_until IS NULL
                OR c.measure_claimed_until < NOW())
           AND NOT EXISTS (
             SELECT 1 FROM compute_cloud_volume_meter_writers w
              WHERE w.volume_id=c.id AND w.until > NOW())
         ORDER BY c.measure_next_at NULLS FIRST, c.id
         LIMIT $1
         FOR UPDATE SKIP LOCKED)
      RETURNING v.id, v.bucket, v.role, v.owner_account_id,
                COALESCE(v.vm_id, v.detached_from_vm_id) AS vm_id,
                v.measure_claim AS claim,
                COALESCE(v.meter_generation, 0)::text AS generation,
                COALESCE(v.measure_failures, 0) AS failures`,
    [limit, CLAIM_MS],
  );
  return rows;
}

export type MeasureResult =
  | { id: string; outcome: "measured"; bytes: number }
  | { id: string; outcome: "changed" | "lost" | "failed" };

/** Accept a measurement: one transaction, under the volume's row lock. */
async function accept(c: Claim, bytes: number): Promise<MeasureResult> {
  return await inTransaction(async (client) => {
    const { rows } = await client.query(
      `SELECT state, measure_claim, COALESCE(meter_generation, 0)::text AS generation,
              ${VOLUME_ESTIMATE_SQL} AS estimate,
              EXISTS (SELECT 1 FROM compute_cloud_volume_meter_writers w
                       WHERE w.volume_id=v.id AND w.until > NOW()) AS writing
         FROM compute_cloud_volumes v WHERE id=$1 FOR UPDATE`,
      [c.id],
    );
    const v = rows[0];
    // deleted, being deleted, or another worker's claim now: not ours
    if (!v || v.state === "deleting" || v.measure_claim !== c.claim) {
      return { id: c.id, outcome: "lost" as const };
    }
    if (v.generation !== c.generation || v.writing) {
      await client.query(
        `UPDATE compute_cloud_volumes
            SET measure_claim=NULL, measure_claimed_until=NULL,
                measure_next_at=NOW() + ($2::int * interval '1 millisecond')
          WHERE id=$1`,
        [c.id, CHANGED_RETRY_MS],
      );
      return { id: c.id, outcome: "changed" as const };
    }
    // next: once in the next UTC day, at a time of day spread by volume
    await client.query(
      `UPDATE compute_cloud_volumes
          SET stored_bytes=$2, stored_bytes_at=NOW(),
              pushed_bytes_since_measured=0,
              meter_generation=COALESCE(meter_generation, 0) + 1,
              measure_claim=NULL, measure_claimed_until=NULL,
              measure_failures=0, measure_error=NULL,
              measure_next_at=date_trunc('day', NOW() AT TIME ZONE 'UTC')
                + interval '1 day'
                + (('x' || substr(md5(id::text), 1, 6))::bit(24)::int
                   % 43200) * interval '1 second'
        WHERE id=$1`,
      [c.id, bytes],
    );
    await recordMeterEvent(client, c.id, {
      before: Number(v.estimate),
      after: bytes,
      measured: bytes,
    });
    return { id: c.id, outcome: "measured" as const, bytes };
  });
}

async function recordFailure(c: Claim, err: unknown): Promise<void> {
  const delay = Math.min(
    FAILURE_RETRY_MAX_MS,
    FAILURE_RETRY_MS * 2 ** Math.min(10, c.failures),
  );
  await getPool().query(
    `UPDATE compute_cloud_volumes
        SET measure_claim=NULL, measure_claimed_until=NULL,
            measure_failures=COALESCE(measure_failures, 0) + 1,
            measure_error=$3,
            measure_next_at=NOW() + ($4::int * interval '1 millisecond')
      WHERE id=$1 AND measure_claim=$2`,
    [c.id, c.claim, `${(err as Error)?.message ?? err}`.slice(0, 300), delay],
  );
}

/** Measure the claimed volume; never throws (its failure is recorded on
 * the volume and it is retried later). */
async function measureOne(
  c: Claim,
  sizer: VolumeSizer,
  deadlineMs: number,
): Promise<MeasureResult> {
  try {
    const bytes = await sizer(c, { deadline: Date.now() + deadlineMs });
    return await accept(c, bytes);
  } catch (err) {
    logger.warn("cloud /home storage not measured (retried later)", {
      volume_id: c.id,
      err: `${err}`.slice(0, 300),
    });
    await recordFailure(c, err).catch((err2) =>
      logger.warn("measurement failure not recorded (the claim expires)", {
        volume_id: c.id,
        err: `${err2}`.slice(0, 200),
      }),
    );
    return { id: c.id, outcome: "failed" };
  }
}

/** Measure the volumes due, a batch at a time, until none are due or the
 * budget is spent. */
export async function measureCloudVolumeStorage({
  sizer = sizeVolumeInR2,
  batch = 20,
  budgetMs = STORAGE_PASS_BUDGET_MS,
  deadlineMs = STORAGE_LISTING_DEADLINE_MS,
}: {
  sizer?: VolumeSizer;
  batch?: number;
  budgetMs?: number;
  deadlineMs?: number;
} = {}): Promise<MeasureResult[]> {
  const start = Date.now();
  const results: MeasureResult[] = [];
  while (Date.now() - start < budgetMs) {
    const claims = await claimDue(batch);
    if (!claims.length) break;
    for (const c of claims) {
      results.push(await measureOne(c, sizer, deadlineMs));
    }
  }
  return results;
}

/** The worker's pass: the rollover (every volume's rows through today),
 * expired writers removed, then the measurements due. */
export async function runStorageMeter(
  opts: Parameters<typeof measureCloudVolumeStorage>[0] = {},
): Promise<{ rolled: number; measured: MeasureResult[] }> {
  let rolled = 0;
  for (;;) {
    const n = await rollMeterDays({ limit: 500 });
    rolled += n;
    if (n < 500) break;
  }
  await pruneMeterWriters();
  return { rolled, measured: await measureCloudVolumeStorage(opts) };
}
