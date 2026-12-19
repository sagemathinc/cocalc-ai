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
// - The sweep claims rows atomically (FOR UPDATE SKIP LOCKED; a claim older
//   than CLAIM_STALE_MS is taken over), rechecks the hold before sending,
//   and records delivery only under its own claim. An alert whose episode
//   ended, or was replaced by a new one, is superseded and never sent.
// - The episode and kind are in the subject, and the message system dedups
//   by subject: a crash after the send and before the record sends nothing
//   new on the retry (it returns the earlier message), and an alert of
//   another episode is never taken for this one.
// - A site with no admin to send to: not delivered (the owner is then told
//   to contact support), logged, retried.
// - The text is fixed: volume and VM ids only.

import { randomUUID } from "node:crypto";
import getLogger from "@cocalc/backend/logger";
import getPool from "@cocalc/database/pool";
import adminAlert from "@cocalc/server/messages/admin-alert";
import { seedCloudVolumeRepairEpisodes } from "./volumes";

const logger = getLogger("server:compute:cloud-home:repair-alerts");

export const REPAIR_ALERT_AGE_MS = 24 * 60 * 60 * 1000;
export const REPAIR_ALERT_CLAIM_STALE_MS = 10 * 60 * 1000;
/** the message system's dedup window for these alerts: longer than any
 * retry of one alert */
const DEDUP_MINUTES = 60 * 24 * 30;
const BATCH = 20;

export type RepairAlertKind = "initial" | "age24h";

interface ClaimedAlert {
  id: string;
  episode_id: string;
  volume_id: string;
  vm_id: string | null;
  kind: RepairAlertKind;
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
}): string {
  return [
    `Saving of cloud /home volume ${alert.volume_id} (VM ${alert.vm_id ?? "none"}) is held because the saved copy (HEAD) needs repair.`,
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

/** Undelivered alerts whose hold ended or became another episode. */
async function supersedeEndedAlerts(): Promise<void> {
  await getPool().query(
    `UPDATE compute_cloud_volume_repair_alerts a
        SET superseded_at=NOW(), claimed_by=NULL, claimed_at=NULL
      WHERE a.delivered_at IS NULL AND a.superseded_at IS NULL
        AND a.kind IN ('initial', 'age24h')
        AND NOT EXISTS (
          SELECT 1 FROM compute_cloud_volumes v
           WHERE v.id = a.volume_id AND v.repair_required_at IS NOT NULL
             AND v.repair_episode_id = a.episode_id)`,
  );
}

async function claimAlerts(worker: string): Promise<ClaimedAlert[]> {
  const { rows } = await getPool().query(
    `UPDATE compute_cloud_volume_repair_alerts
        SET claimed_by=$1, claimed_at=NOW(), attempts=COALESCE(attempts, 0) + 1
      WHERE id IN (
        SELECT id FROM compute_cloud_volume_repair_alerts
         WHERE delivered_at IS NULL AND superseded_at IS NULL
           AND kind IN ('initial', 'age24h')
           AND (claimed_at IS NULL
                OR claimed_at <= NOW() - ($2::bigint * interval '1 millisecond'))
         ORDER BY created, id
         LIMIT $3 FOR UPDATE SKIP LOCKED)
      RETURNING id, episode_id, volume_id, vm_id, kind`,
    [worker, REPAIR_ALERT_CLAIM_STALE_MS, BATCH],
  );
  return rows.map((row) => ({
    id: `${row.id}`,
    episode_id: `${row.episode_id}`,
    volume_id: `${row.volume_id}`,
    vm_id: row.vm_id == null ? null : `${row.vm_id}`,
    kind: row.kind,
  }));
}

/** The alert's hold is still the volume's current one. */
async function stillHeld(alert: ClaimedAlert): Promise<boolean> {
  const { rows } = await getPool().query(
    `SELECT 1 FROM compute_cloud_volumes
      WHERE id=$1 AND repair_required_at IS NOT NULL AND repair_episode_id=$2`,
    [alert.volume_id, alert.episode_id],
  );
  return rows.length > 0;
}

async function release(
  alert: ClaimedAlert,
  worker: string,
  error: string,
): Promise<void> {
  await getPool().query(
    `UPDATE compute_cloud_volume_repair_alerts
        SET claimed_by=NULL, claimed_at=NULL, last_error=$3
      WHERE id=$1 AND claimed_by=$2`,
    [alert.id, worker, error.slice(0, 500)],
  );
}

async function deliver(alert: ClaimedAlert, worker: string): Promise<boolean> {
  if (!(await stillHeld(alert))) {
    await getPool().query(
      `UPDATE compute_cloud_volume_repair_alerts
          SET superseded_at=NOW(), claimed_by=NULL, claimed_at=NULL
        WHERE id=$1 AND claimed_by=$2 AND delivered_at IS NULL`,
      [alert.id, worker],
    );
    return false;
  }
  let message_id: number | undefined;
  try {
    message_id = await adminAlert({
      subject: repairAlertSubject(alert),
      body: repairAlertBody(alert),
      errorOnFail: true,
      dedupBySubject: true,
      dedupMinutes: DEDUP_MINUTES,
    });
  } catch (err) {
    logger.warn("cloud /home repair alert not sent (retried)", {
      volume_id: alert.volume_id,
      kind: alert.kind,
      err: `${err}`.slice(0, 200),
    });
    await release(alert, worker, "send failed");
    return false;
  }
  if (message_id == null) {
    // (no admin to send it to: not delivered; the owner is told to
    //  contact support)
    logger.warn("cloud /home repair alert: no admin to send it to", {
      volume_id: alert.volume_id,
      kind: alert.kind,
    });
    await release(alert, worker, "no recipient");
    return false;
  }
  await getPool().query(
    `UPDATE compute_cloud_volume_repair_alerts
        SET delivered_at=NOW(), message_id=$3, last_error=NULL,
            claimed_by=NULL, claimed_at=NULL
      WHERE id=$1 AND claimed_by=$2 AND delivered_at IS NULL`,
    [alert.id, worker, message_id],
  );
  return true;
}

/** One pass: seed episodes of holds marked before them, create the due
 * alerts, supersede ended ones, then send what this sweeper claims. */
export async function sweepCloudVolumeRepairAlerts({
  worker = randomUUID(),
}: { worker?: string } = {}): Promise<{ delivered: number }> {
  await seedCloudVolumeRepairEpisodes();
  await createDueAlerts();
  await supersedeEndedAlerts();
  let delivered = 0;
  for (const alert of await claimAlerts(worker)) {
    if (await deliver(alert, worker)) delivered += 1;
  }
  return { delivered };
}
