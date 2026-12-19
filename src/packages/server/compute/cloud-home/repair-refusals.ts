/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Bounded audit of refused cloud /home repair calls (repair-rpc.ts): every
// refusal still happens, but a caller can't flood the audit log.
//
// - Key (actor, code): an account id (or "invalid") and the fixed refusal
//   code. The requested bay or volume doesn't make a new key.
// - Per one-minute window, the first refusal per key is written in full
//   (central_log cloud_home_repair_refused). Later ones in that window are
//   counted, not written.
// - When the window rolls (at the next refusal for that key, or the sweep),
//   one summary row is written (cloud_home_repair_refused_summary): the
//   code, the actor, the window, the exact suppressed count, and the
//   distinct refused targets: up to 10 samples, and
//   distinct_targets_capped, the number of distinct targets, exact up to
//   10, else "more than 10" (never a larger number).
// - Counters live in the database (a row per key, upserted under a row
//   lock), so a restart loses no count.
// - A caller who isn't a site admin with more than 50 refused repair calls
//   in an hour raises one admin alert per actor per UTC day: ids and fixed
//   text only (actor id, count, hour, the capped distinct-target value).
//   Admins' own refusals never raise it.

import getLogger from "@cocalc/backend/logger";
import getPool from "@cocalc/database/pool";
import centralLog from "@cocalc/database/postgres/central-log";
import isAdmin from "@cocalc/server/accounts/is-admin";
import adminAlert from "@cocalc/server/messages/admin-alert";
import { isValidUUID } from "@cocalc/util/misc";

const logger = getLogger("server:compute:cloud-home:repair-refusals");

export const REFUSAL_WINDOW_MS = 60_000;
export const MAX_SAMPLES = 10;
export const PROBING_THRESHOLD = 50;
export const MORE_THAN_10 = "more than 10";

export interface RefusalTarget {
  bay_id: string;
  volume_id: string;
}

/** distinct targets: exact up to 10, else "more than 10" */
export function distinctTargetsCapped(
  samples: RefusalTarget[],
  overflow: boolean,
): number | typeof MORE_THAN_10 {
  return overflow ? MORE_THAN_10 : samples.length;
}

function sameTarget(a: RefusalTarget, b: RefusalTarget): boolean {
  return a.bay_id === b.bay_id && a.volume_id === b.volume_id;
}

/** Add a target to up to 10 samples; past them, set overflow. */
function addSample(
  samples: RefusalTarget[],
  overflow: boolean,
  target: RefusalTarget,
): { samples: RefusalTarget[]; overflow: boolean } {
  if (samples.some((s) => sameTarget(s, target))) return { samples, overflow };
  if (samples.length < MAX_SAMPLES) {
    return { samples: [...samples, target], overflow };
  }
  return { samples, overflow: true };
}

function actorKey(account_id?: string): string {
  return account_id && isValidUUID(account_id) ? account_id : "invalid";
}

async function writeSummary(row: {
  actor_key: string;
  code: string;
  window_start: Date;
  suppressed_count: number;
  samples: RefusalTarget[] | null;
  overflow: boolean;
}): Promise<void> {
  const samples = row.samples ?? [];
  await centralLog({
    event: "cloud_home_repair_refused_summary",
    value: {
      actor_account_id: row.actor_key === "invalid" ? null : row.actor_key,
      code: row.code,
      window_start: new Date(row.window_start).toISOString(),
      window_end: new Date(
        new Date(row.window_start).valueOf() + REFUSAL_WINDOW_MS,
      ).toISOString(),
      suppressed_count: row.suppressed_count,
      distinct_targets_capped: distinctTargetsCapped(samples, row.overflow),
      samples,
    },
  });
}

/** Record one refusal: write it in full, or count it, per the rule above.
 * `full` is the full row's value. Never throws. */
export async function recordRepairRefusal({
  account_id,
  code,
  target,
  full,
}: {
  account_id?: string;
  code: string;
  target: RefusalTarget;
  full: Record<string, unknown>;
}): Promise<void> {
  const key = actorKey(account_id);
  try {
    let summary: Parameters<typeof writeSummary>[0] | undefined;
    let writeFull = false;
    const client = await getPool().connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO compute_cloud_volume_repair_refusal_counters
           (actor_key, code, window_start, suppressed_count, samples, overflow)
         VALUES ($1, $2, 'epoch', 0, '[]'::jsonb, false)
         ON CONFLICT (actor_key, code) DO NOTHING`,
        [key, code],
      );
      const { rows } = await client.query(
        `SELECT actor_key, code, window_start, suppressed_count, samples, overflow,
                window_start + ($3::bigint * interval '1 millisecond') <= NOW() AS rolled
           FROM compute_cloud_volume_repair_refusal_counters
          WHERE actor_key=$1 AND code=$2 FOR UPDATE`,
        [key, code, REFUSAL_WINDOW_MS],
      );
      const row = rows[0];
      if (row.rolled) {
        // (the previous window's summary, if anything was counted; then a
        //  new window whose first refusal is this one, written in full)
        if (Number(row.suppressed_count) > 0) {
          summary = {
            ...row,
            suppressed_count: Number(row.suppressed_count),
          };
        }
        await client.query(
          `UPDATE compute_cloud_volume_repair_refusal_counters
              SET window_start=NOW(), suppressed_count=0, samples=$3::jsonb,
                  overflow=false
            WHERE actor_key=$1 AND code=$2`,
          [key, code, JSON.stringify([target])],
        );
        writeFull = true;
      } else {
        const next = addSample(row.samples ?? [], !!row.overflow, target);
        await client.query(
          `UPDATE compute_cloud_volume_repair_refusal_counters
              SET suppressed_count=suppressed_count + 1, samples=$3::jsonb,
                  overflow=$4
            WHERE actor_key=$1 AND code=$2`,
          [key, code, JSON.stringify(next.samples), next.overflow],
        );
      }
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
    if (summary) await writeSummary(summary);
    if (writeFull) {
      await centralLog({ event: "cloud_home_repair_refused", value: full });
    }
  } catch (err) {
    logger.error("cloud /home repair refusal not audited", {
      code,
      err: `${err}`.slice(0, 200),
    });
  }
  await countProbing(key, target).catch((err) =>
    logger.warn("cloud /home repair probing count failed", {
      err: `${err}`.slice(0, 200),
    }),
  );
}

/** The summaries of windows that rolled without a later refusal (the
 * sweep). Returns how many were written. */
export async function flushRepairRefusalSummaries(): Promise<number> {
  const client = await getPool().connect();
  const due: Parameters<typeof writeSummary>[0][] = [];
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      `SELECT actor_key, code, window_start, suppressed_count, samples, overflow
         FROM compute_cloud_volume_repair_refusal_counters
        WHERE suppressed_count > 0
          AND window_start + ($1::bigint * interval '1 millisecond') <= NOW()
        FOR UPDATE SKIP LOCKED`,
      [REFUSAL_WINDOW_MS],
    );
    for (const row of rows) {
      due.push({ ...row, suppressed_count: Number(row.suppressed_count) });
      // (counted out: the next refusal for this key starts a new window)
      await client.query(
        `UPDATE compute_cloud_volume_repair_refusal_counters
            SET suppressed_count=0, samples='[]'::jsonb, overflow=false
          WHERE actor_key=$1 AND code=$2`,
        [row.actor_key, row.code],
      );
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  for (const row of due) await writeSummary(row);
  return due.length;
}

/** Count a refusal toward the hourly probing alert (non-admins only). */
async function countProbing(key: string, target: RefusalTarget) {
  const client = await getPool().connect();
  let alert:
    | {
        refusals: number;
        hour_start: Date;
        distinct: number | string;
        day: string;
      }
    | undefined;
  try {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO compute_cloud_volume_repair_probe_counters
         (actor_key, hour_start, refusals, samples, overflow)
       VALUES ($1, date_trunc('hour', NOW()), 0, '[]'::jsonb, false)
       ON CONFLICT (actor_key, hour_start) DO NOTHING`,
      [key],
    );
    const { rows } = await client.query(
      `SELECT hour_start, refusals, samples, overflow, alerted_day,
              to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS today
         FROM compute_cloud_volume_repair_probe_counters
        WHERE actor_key=$1 AND hour_start=date_trunc('hour', NOW())
        FOR UPDATE`,
      [key],
    );
    const row = rows[0];
    const next = addSample(row.samples ?? [], !!row.overflow, target);
    const refusals = Number(row.refusals) + 1;
    await client.query(
      `UPDATE compute_cloud_volume_repair_probe_counters
          SET refusals=$3, samples=$4::jsonb, overflow=$5
        WHERE actor_key=$1 AND hour_start=$2`,
      [
        key,
        row.hour_start,
        refusals,
        JSON.stringify(next.samples),
        next.overflow,
      ],
    );
    if (refusals > PROBING_THRESHOLD) {
      // (once per actor per UTC day, across hours)
      const { rows: done } = await client.query(
        `SELECT 1 FROM compute_cloud_volume_repair_probe_counters
          WHERE actor_key=$1 AND alerted_day=$2 LIMIT 1`,
        [key, row.today],
      );
      if (!done.length) {
        alert = {
          refusals,
          hour_start: row.hour_start,
          distinct: distinctTargetsCapped(next.samples, next.overflow),
          day: row.today,
        };
      }
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  if (!alert) return;
  // (admins' own refusals never raise it; an unknown actor is no admin)
  if (key !== "invalid" && (await isAdmin(key).catch(() => false))) return;
  const sent = await adminAlert({
    subject: `repair RPC probing: ${key}, ${alert.day}`,
    body: `Account ${key} made ${alert.refusals} refused cloud /home repair calls in the hour from ${new Date(alert.hour_start).toISOString()} (distinct targets: ${alert.distinct}). Not a page; see the cloud_home_repair_refused audit rows.`,
    dedupBySubject: true,
    dedupMinutes: 24 * 60,
  });
  if (sent != null) {
    await getPool().query(
      `UPDATE compute_cloud_volume_repair_probe_counters
          SET alerted_day=$3 WHERE actor_key=$1 AND hour_start=$2`,
      [key, alert.hour_start, alert.day],
    );
  }
}
