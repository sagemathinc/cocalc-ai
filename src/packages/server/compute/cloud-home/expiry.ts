/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Kept cloud /home volumes are never deleted automatically (see docs:
// Deletion; like a provider disk, deleted with its VM or never). Instead their
// owners are reminded that the data is still there, and billed: through the
// compute notifications, when the system kept a volume (nobody chose Keep),
// and then every CLOUD_VOLUME_REMINDER_DAYS. An expiry set before this
// changed is cleared.

import { v5 as uuidv5 } from "uuid";
import getLogger from "@cocalc/backend/logger";
import getPool from "@cocalc/database/pool";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import type { ComputeResourceNotice } from "@cocalc/util/compute-notifications";
import { sendComputeResourceNotice } from "../funding/resource-notices";
import { recordCloudVolumeEventBestEffort } from "./audit";
import type { ShreddedCloudVolume } from "./deletion";

const logger = getLogger("server:compute:cloud-home:expiry");

/** An owner is reminded of a kept volume this often. */
export const CLOUD_VOLUME_REMINDER_DAYS = 30;

/** After a failed delivery: 10 minutes, doubling up to 6 hours. */
const REMINDER_RETRY_MS = 10 * 60_000;
const REMINDER_RETRY_MAX_MS = 6 * 60 * 60_000;

export type CloudVolumeNotify = (
  notice: ComputeResourceNotice,
) => Promise<void>;

/** Clear expiries set before kept volumes stopped expiring. */
export async function clearLegacyCloudVolumeExpiry(): Promise<number> {
  const { rowCount } = await getPool().query(
    `UPDATE compute_cloud_volumes
        SET expires_at=NULL, expiry_notified_days=NULL, updated_at=NOW()
      WHERE expires_at IS NOT NULL AND state <> 'deleting'`,
  );
  return rowCount ?? 0;
}

/** Remind owners of their kept volumes: at once for one the system kept
 * (the owner didn't choose Keep), then every CLOUD_VOLUME_REMINDER_DAYS
 * after it was kept. A reminder is marked sent only after it was
 * delivered; its id is derived from the volume and the reminder's period,
 * so a retry never notifies twice. Returns how many were sent. */
export async function remindKeptCloudVolumes({
  notify = sendComputeResourceNotice,
  limit = 50,
}: { notify?: CloudVolumeNotify; limit?: number } = {}): Promise<number> {
  const { rows } = await getPool().query(
    `SELECT v.id, v.owner_account_id, v.role, v.kept_by,
            v.stored_bytes, v.pushed_bytes_since_measured,
            COALESCE(v.kept_remind_failures, 0) AS failures,
            COALESCE(v.vm_id, v.detached_from_vm_id) AS vm_id,
            vm.name AS vm_name,
            FLOOR(EXTRACT(EPOCH FROM (NOW() - COALESCE(v.detached_at, v.updated_at)))
                  / ($2::int * 86400))::int AS period
       FROM compute_cloud_volumes v
       LEFT JOIN compute_vms vm ON vm.id = COALESCE(v.vm_id, v.detached_from_vm_id)
      WHERE v.state <> 'deleting'
        AND (v.vm_id IS NULL OR vm.desired_state='deleted'
             OR vm.deleted_at IS NOT NULL)
        AND (
          (v.kept_by='system' AND v.kept_reminded_at IS NULL)
          OR COALESCE(v.kept_reminded_at, v.detached_at, v.updated_at)
               <= NOW() - ($2::int * interval '1 day'))
        -- after a failed delivery: not before its retry time
        AND (v.kept_remind_next_at IS NULL OR v.kept_remind_next_at <= NOW())
      ORDER BY COALESCE(v.kept_remind_next_at, v.kept_reminded_at,
                        v.detached_at, v.updated_at), v.id
      LIMIT $1`,
    [limit, CLOUD_VOLUME_REMINDER_DAYS],
  );
  let sent = 0;
  for (const row of rows) {
    const what = row.role === "home" ? "" : `~/${row.role} of `;
    const vm = row.vm_name || `VM ${`${row.vm_id ?? row.id}`.slice(0, 8)}`;
    const stored =
      row.stored_bytes == null && row.pushed_bytes_since_measured == null
        ? undefined
        : Number(row.stored_bytes ?? 0) +
          Number(row.pushed_bytes_since_measured ?? 0);
    try {
      await notify({
        id: uuidv5(
          `cloud-volume-kept:${getConfiguredBayId()}:${row.id}:${row.period}`,
          uuidv5.URL,
        ),
        account_id: row.owner_account_id,
        resource_id: row.id,
        resource_kind: "cloud_volume",
        resource_name: `${what}${vm}`.slice(0, 200),
        action: "delete",
        phase: "completed",
        reason: "cloud_home_volume_kept",
        observed_at: new Date().toISOString(),
        ...(stored != null ? { stored_bytes: stored } : {}),
      });
    } catch (err) {
      logger.warn("kept cloud /home reminder not delivered (retried)", {
        volume_id: row.id,
        err: `${(err as Error)?.message ?? err}`.slice(0, 300),
      });
      // backing off, so the volumes after it are reached
      await getPool()
        .query(
          `UPDATE compute_cloud_volumes
              SET kept_remind_failures=COALESCE(kept_remind_failures, 0) + 1,
                  kept_remind_next_at=NOW() + ($2::int * interval '1 millisecond')
            WHERE id=$1`,
          [
            row.id,
            Math.min(
              REMINDER_RETRY_MAX_MS,
              REMINDER_RETRY_MS * 2 ** Math.min(10, Number(row.failures)),
            ),
          ],
        )
        .catch(() => {});
      continue;
    }
    await getPool().query(
      `UPDATE compute_cloud_volumes
          SET kept_reminded_at=NOW(), kept_remind_next_at=NULL,
              kept_remind_failures=0
        WHERE id=$1`,
      [row.id],
    );
    await recordCloudVolumeEventBestEffort({
      volume_id: row.id,
      action: "cloud_home_volume_kept_reminded",
      status: "success",
      actor_kind: "system",
      details: {
        vm_id: row.vm_id,
        role: row.role,
        stored_bytes: stored ?? null,
      },
    });
    sent += 1;
  }
  return sent;
}

/** One pass: legacy expiries are cleared (nothing is deleted), then owners
 * of kept volumes are reminded. */
export async function maintainKeptCloudVolumes(
  opts: { notify?: CloudVolumeNotify } = {},
): Promise<{ expired: ShreddedCloudVolume[]; notified: number }> {
  await clearLegacyCloudVolumeExpiry();
  const notified = await remindKeptCloudVolumes(opts);
  return { expired: [], notified };
}
