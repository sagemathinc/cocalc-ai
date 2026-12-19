/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Alerts to CoCalc's admins about cloud /home volumes whose saving is held
// because the saved copy (HEAD) needs a repair (compute_cloud_volumes
// .repair_required_at; see volumes.ts recordCloudVolumeRepairRequired).
//
// - One alert per hold episode and kind (table
//   compute_cloud_volume_repair_alerts, unique (episode_id, kind)):
//   'initial' when the hold begins and 'age24h' once it is a day old. A
//   repeat mark in the same episode adds none. ('cleared' is the reviewed
//   repair's, which isn't in this module.)
// - The rows are created by the sweep from the volumes themselves, so a
//   hold whose alert row was never written (a crash right after the mark)
//   is recovered on the next pass.
// - Exactly once: the message is stored in the same transaction that
//   records the alert as delivered (adminAlert's `client`), with the
//   alert's row locked (SELECT ... FOR UPDATE SKIP LOCKED) and recorded
//   only if still undelivered (UPDATE ... WHERE delivered_at IS NULL
//   RETURNING; else the whole transaction, message included, rolls back).
//   The row is unique per episode and kind, so a second message for one
//   alert can never be committed: another sweeper skips the locked row, and
//   a sender that stalls or loses its connection commits nothing (its lock
//   and its message go with its transaction). There are no claims that
//   expire, and nothing to find after a crash.
// - A sweep counts only the deliveries it committed itself.
// - The hold is rechecked before sending, with the volume's row locked
//   (FOR SHARE) until the commit: an alert whose hold ended, or became
//   another episode, is superseded and never sent, and a hold can't end
//   between the check and the commit.
// - The message's account notices (the admins' visible delivery: system
//   messages aren't in their inbox) are written in the same transaction
//   (send's `client`), so a delivery is never recorded without them.
// - A failed send (or a site with no admin to send to, so the owner is told
//   to contact support) is retried with backoff (up to an hour); the oldest
//   failing alerts can't starve the others (least-tried first).
// - The text is fixed: the volume, VM and owning bay ids only (the bay and
//   the volume id are a repair's address).

import getLogger from "@cocalc/backend/logger";
import getPool from "@cocalc/database/pool";
import type { PoolClient } from "@cocalc/database/pool";
import adminAlert from "@cocalc/server/messages/admin-alert";
import { afterMessageCommitted } from "@cocalc/server/messages/send";
import { seedCloudVolumeRepairEpisodes } from "./volumes";

const logger = getLogger("server:compute:cloud-home:repair-alerts");

export const REPAIR_ALERT_AGE_MS = 24 * 60 * 60 * 1000;
/** the longest wait before retrying a failed delivery */
export const REPAIR_ALERT_MAX_BACKOFF_MS = 60 * 60 * 1000;
/** at most this many deliveries tried per pass */
const BATCH = 20;

export type RepairAlertKind = "initial" | "age24h";

interface Alert {
  id: string;
  episode_id: string;
  volume_id: string;
  vm_id: string | null;
  kind: RepairAlertKind;
  created: Date;
  attempts: number;
}

export function repairAlertSubject(alert: {
  kind: RepairAlertKind;
  volume_id: string;
  episode_id: string;
}): string {
  const what =
    alert.kind === "age24h"
      ? "cloud /home saving held for repair for over 24 hours"
      : "cloud /home saving held for repair";
  return `${what}: volume ${alert.volume_id} (episode ${alert.episode_id}, ${alert.kind})`;
}

export function repairAlertBody(alert: {
  kind: RepairAlertKind;
  volume_id: string;
  vm_id: string | null;
  /** the volume's owning bay, from its locked row: the address of a repair
   * ({bay_id, volume_id}) */
  bay_id: string;
}): string {
  return [
    `Saving of cloud /home volume ${alert.volume_id} (VM ${alert.vm_id ?? "none"}, bay ${alert.bay_id}) is held because the saved copy (HEAD) needs repair.`,
    alert.kind === "age24h" ? "The hold is over 24 hours old." : "",
    "A save never clears this; see the runbook (managed VM cloud /home: repair of a saved copy).",
  ]
    .filter(Boolean)
    .join(" ");
}

/** Create the due alert rows (idempotent). */
async function createDueAlerts(): Promise<void> {
  await getPool().query(
    `INSERT INTO compute_cloud_volume_repair_alerts
       (id, episode_id, volume_id, vm_id, kind, created, attempts)
     SELECT gen_random_uuid(), v.repair_episode_id, v.id, v.vm_id, k.kind, NOW(), 0
       FROM compute_cloud_volumes v
       CROSS JOIN (VALUES ('initial'), ('age24h')) AS k(kind)
      WHERE v.repair_required_at IS NOT NULL AND v.repair_episode_id IS NOT NULL
        AND (k.kind = 'initial'
             OR v.repair_required_at <= NOW() - ($1::bigint * interval '1 millisecond'))
     ON CONFLICT (episode_id, kind) DO NOTHING`,
    [REPAIR_ALERT_AGE_MS],
  );
}

/** the WHERE of an alert whose hold ended or became another episode */
const HOLD_ENDED_SQL = `NOT EXISTS (
  SELECT 1 FROM compute_cloud_volumes v
   WHERE v.id = a.volume_id AND v.repair_required_at IS NOT NULL
     AND v.repair_episode_id = a.episode_id)`;

/** Undelivered alerts whose hold ended or became another episode (rows a
 * sender holds are skipped: it rechecks them itself). */
async function supersedeEndedAlerts(): Promise<void> {
  await getPool().query(
    `UPDATE compute_cloud_volume_repair_alerts
        SET superseded_at=NOW()
      WHERE id IN (
        SELECT a.id FROM compute_cloud_volume_repair_alerts a
         WHERE a.delivered_at IS NULL AND a.superseded_at IS NULL
           AND a.kind IN ('initial', 'age24h') AND ${HOLD_ENDED_SQL}
         FOR UPDATE SKIP LOCKED)`,
  );
}

type Db = PoolClient;

/** Lock the next alert due for delivery (skipping those another sender
 * holds, and those tried in this pass). */
async function lockNextDue(db: Db, skip: string[]): Promise<Alert | undefined> {
  const { rows } = await db.query(
    `SELECT id, episode_id, volume_id, vm_id, kind, created, attempts
       FROM compute_cloud_volume_repair_alerts
      WHERE delivered_at IS NULL AND superseded_at IS NULL
        AND kind IN ('initial', 'age24h')
        AND COALESCE(next_attempt_at, 'epoch') <= NOW()
        AND NOT (id = ANY($1::uuid[]))
      ORDER BY attempts, created, id
      LIMIT 1 FOR UPDATE SKIP LOCKED`,
    [skip],
  );
  const row = rows[0];
  if (!row) return undefined;
  return {
    id: `${row.id}`,
    episode_id: `${row.episode_id}`,
    volume_id: `${row.volume_id}`,
    vm_id: row.vm_id == null ? null : `${row.vm_id}`,
    kind: row.kind,
    created: row.created,
    attempts: Number(row.attempts ?? 0),
  };
}

type Outcome = { delivered: number } | "superseded" | "failed";

/** With the alert's row locked (in db's transaction). The volume's row is
 * locked too (FOR SHARE) while it is still held in this episode: a clear or
 * a new mark waits until the delivery commits, so an alert is never
 * committed for a hold that already ended. (Lock order: the alert's row,
 * then the volume's; nothing locks them the other way round.) */
async function deliverLocked(db: Db, alert: Alert): Promise<Outcome> {
  const { rows: held } = await db.query(
    `SELECT owning_bay_id FROM compute_cloud_volumes
      WHERE id=$1 AND repair_required_at IS NOT NULL AND repair_episode_id=$2
      FOR SHARE`,
    [alert.volume_id, alert.episode_id],
  );
  if (!held.length) {
    await db.query(
      `UPDATE compute_cloud_volume_repair_alerts SET superseded_at=NOW()
        WHERE id=$1`,
      [alert.id],
    );
    return "superseded";
  }
  let message_id: number | undefined;
  let error: string | undefined;
  // (a failed send doesn't abort the transaction: its failure is recorded)
  await db.query("SAVEPOINT repair_alert_send");
  try {
    message_id = await adminAlert({
      subject: repairAlertSubject(alert),
      body: repairAlertBody({ ...alert, bay_id: `${held[0].owning_bay_id}` }),
      errorOnFail: true,
      dedupBySubject: true,
      client: db,
    });
    if (message_id == null) error = "no recipient";
  } catch (err) {
    await db.query("ROLLBACK TO SAVEPOINT repair_alert_send");
    logger.warn("cloud /home repair alert not sent (retried)", {
      volume_id: alert.volume_id,
      kind: alert.kind,
      err: `${err}`.slice(0, 200),
    });
    error = "send failed";
  }
  if (message_id == null) {
    if (error === "no recipient") {
      logger.warn("cloud /home repair alert: no admin to send it to", {
        volume_id: alert.volume_id,
        kind: alert.kind,
      });
    }
    // (backoff: 1, 2, 4, ... minutes, at most an hour)
    const backoffMs = Math.min(
      REPAIR_ALERT_MAX_BACKOFF_MS,
      60_000 * 2 ** Math.min(alert.attempts, 20),
    );
    await db.query(
      `UPDATE compute_cloud_volume_repair_alerts
          SET attempts=attempts + 1, last_error=$2,
              next_attempt_at=NOW() + ($3::bigint * interval '1 millisecond')
        WHERE id=$1`,
      [alert.id, error ?? "send failed", backoffMs],
    );
    return "failed";
  }
  const { rows } = await db.query(
    `UPDATE compute_cloud_volume_repair_alerts
        SET delivered_at=NOW(), message_id=$2, attempts=attempts + 1,
            last_error=NULL, next_attempt_at=NULL
      WHERE id=$1 AND delivered_at IS NULL
      RETURNING message_id`,
    [alert.id, message_id],
  );
  // (not ours to record: the whole transaction, message included, is
  //  rolled back by the caller)
  if (!rows.length) throw new AlertAlreadyDelivered();
  return { delivered: Number(rows[0].message_id) };
}

class AlertAlreadyDelivered extends Error {
  constructor() {
    super("the alert was already delivered");
  }
}

/** One pass: seed episodes of holds marked before them, create the due
 * alerts, supersede ended ones, then deliver what is due. Returns how many
 * deliveries this pass recorded (committed). */
export async function sweepCloudVolumeRepairAlerts(): Promise<{
  delivered: number;
}> {
  await seedCloudVolumeRepairEpisodes();
  await createDueAlerts();
  await supersedeEndedAlerts();
  let delivered = 0;
  const tried: string[] = [];
  const client = await getPool().connect();
  let broken: Error | undefined;
  // (a connection lost while checked out: its error ends this pass, never
  //  the process)
  const onError = (err: Error) => {
    broken = err;
  };
  client.on("error", onError);
  try {
    for (let i = 0; i < BATCH; i++) {
      await client.query("BEGIN");
      let outcome: Outcome | undefined;
      try {
        const alert = await lockNextDue(client, tried);
        if (!alert) {
          await client.query("ROLLBACK");
          break;
        }
        tried.push(alert.id);
        outcome = await deliverLocked(client, alert);
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK").catch((rollbackErr) => {
          broken = rollbackErr;
        });
        if (err instanceof AlertAlreadyDelivered) continue;
        throw err;
      }
      if (typeof outcome === "object") {
        delivered += 1;
        // (unread counts and the admins' notices, now that it exists)
        await afterMessageCommitted(outcome.delivered);
      }
    }
  } finally {
    // (a connection that was lost or couldn't even roll back isn't reused)
    client.removeListener("error", onError);
    client.release(broken);
  }
  return { delivered };
}
