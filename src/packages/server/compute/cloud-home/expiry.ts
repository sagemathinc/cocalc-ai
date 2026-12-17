/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Kept cloud /home volumes expire (docs/managed-vm-cloud-home.md,
// "Deletion"): the owner is told 7 days and 1 day before expires_at
// (through the compute notifications), can renew (deletion.ts,
// renewKeptCloudVolume), and at expiry the volume is crypto-shredded and
// cleaned up like any deleted volume (delete_reason 'expired').

import { v5 as uuidv5 } from "uuid";
import getLogger from "@cocalc/backend/logger";
import getPool from "@cocalc/database/pool";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import type { ComputeResourceNotice } from "@cocalc/util/compute-notifications";
import { sendComputeResourceNotice } from "../funding/resource-notices";
import { recordCloudVolumeEventBestEffort } from "./audit";
import {
  CLOUD_VOLUME_KEEP_DAYS,
  expireKeptCloudVolumes,
  type ShreddedCloudVolume,
} from "./deletion";

const logger = getLogger("server:compute:cloud-home:expiry");

/** Notices go out this many days before expiry (each once per expiry). */
export const CLOUD_VOLUME_EXPIRY_NOTICE_DAYS = [7, 1] as const;

export type CloudVolumeNotify = (
  notice: ComputeResourceNotice,
) => Promise<void>;

/** Tell owners whose kept volumes expire within 7 days (and again within 1
 * day). A notice is marked sent only after it was delivered; its id is
 * derived from the volume, the expiry and the day count, so a retry never
 * notifies twice. Returns how many were sent. */
export async function notifyExpiringCloudVolumes({
  notify = sendComputeResourceNotice,
  limit = 50,
}: { notify?: CloudVolumeNotify; limit?: number } = {}): Promise<number> {
  const { rows } = await getPool().query(
    `SELECT v.id, v.owner_account_id, v.role, v.expires_at, v.kept_by,
            v.expires_at::text AS expires_at_text,
            COALESCE(v.vm_id, v.detached_from_vm_id) AS vm_id,
            vm.name AS vm_name,
            CASE WHEN v.expires_at <= NOW() + interval '1 day' THEN 1 ELSE 7
            END AS days
       FROM compute_cloud_volumes v
       LEFT JOIN compute_vms vm ON vm.id = COALESCE(v.vm_id, v.detached_from_vm_id)
      WHERE v.state <> 'deleting' AND v.expires_at IS NOT NULL
        AND v.expires_at > NOW() AND v.expires_at <= NOW() + interval '7 days'
        AND (v.vm_id IS NULL OR vm.desired_state='deleted'
             OR vm.deleted_at IS NOT NULL)
        AND COALESCE(v.expiry_notified_days, 1000) >
            CASE WHEN v.expires_at <= NOW() + interval '1 day' THEN 1 ELSE 7 END
      ORDER BY v.expires_at
      LIMIT $1`,
    [limit],
  );
  let sent = 0;
  for (const row of rows) {
    const expires_at = new Date(row.expires_at).toISOString();
    const days = Number(row.days);
    const renew_days =
      CLOUD_VOLUME_KEEP_DAYS[row.kept_by === "owner" ? "owner" : "system"];
    const what = row.role === "home" ? "" : `~/${row.role} of `;
    const vm = row.vm_name || `VM ${`${row.vm_id ?? row.id}`.slice(0, 8)}`;
    try {
      await notify({
        id: uuidv5(
          `cloud-volume-expiry:${getConfiguredBayId()}:${row.id}:${expires_at}:${days}`,
          uuidv5.URL,
        ),
        account_id: row.owner_account_id,
        resource_id: row.id,
        resource_kind: "cloud_volume",
        resource_name: `${what}${vm}`.slice(0, 200),
        action: "delete",
        phase: "requested",
        reason: "cloud_home_volume_expiring",
        observed_at: new Date().toISOString(),
        expires_at,
        renew_days,
      });
    } catch (err) {
      logger.warn("kept cloud /home expiry notice not delivered (retried)", {
        volume_id: row.id,
        err: `${(err as Error)?.message ?? err}`.slice(0, 300),
      });
      continue;
    }
    // only for the expiry it was about (a renewal meanwhile resets it)
    await getPool().query(
      `UPDATE compute_cloud_volumes SET expiry_notified_days=$2
        WHERE id=$1 AND expires_at::text=$3`,
      [row.id, days, row.expires_at_text],
    );
    await recordCloudVolumeEventBestEffort({
      volume_id: row.id,
      action: "cloud_home_volume_expiry_notified",
      status: "success",
      actor_kind: "system",
      details: { vm_id: row.vm_id, role: row.role, days, expires_at },
    });
    sent += 1;
  }
  return sent;
}

/** One pass: expired kept volumes are deleted, then owners of volumes that
 * expire soon are told. */
export async function maintainKeptCloudVolumes(
  opts: { notify?: CloudVolumeNotify } = {},
): Promise<{ expired: ShreddedCloudVolume[]; notified: number }> {
  const expired = await expireKeptCloudVolumes();
  const notified = await notifyExpiringCloudVolumes(opts);
  return { expired, notified };
}
