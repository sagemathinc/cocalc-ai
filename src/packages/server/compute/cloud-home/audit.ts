/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The durable audit of cloud /home volumes: rows in compute_resource_events
// with resource_kind 'cloud_volume' (resource_id = the volume id), next to
// the application log. Ids and fixed classes only: never a secret, password,
// session token, or sb-cloud's text.
//
// Nothing prunes compute_resource_events; these rows must be kept for at
// least a year, so any later retention job has to keep
// resource_kind 'cloud_volume' rows for >= 1 year.

import { randomUUID } from "node:crypto";
import getLogger from "@cocalc/backend/logger";
import getPool, { type PoolClient } from "@cocalc/database/pool";

const logger = getLogger("server:compute:cloud-home:audit");

export type CloudVolumeAuditAction =
  | "cloud_home_credential_minted"
  | "cloud_home_credential_mint_failed"
  | "cloud_home_credential_retired"
  | "cloud_home_restored"
  | "cloud_home_restore_failed"
  | "cloud_home_saved"
  | "cloud_home_save_failed"
  | "cloud_home_save_overdue"
  | "cloud_home_server_held"
  /** an admin's decision about it. "failure": it was refused, and nothing was done */
  | "cloud_home_server_hold_ended"
  | "cloud_home_unsaved_discarded"
  | "cloud_home_unsaved_lost"
  | "cloud_home_retention_run"
  | "cloud_home_retention_failed"
  | "cloud_home_volume_deletion_requested"
  | "cloud_home_volume_purged";

/** At most one sampled event per volume and action in this window: a
 * periodic save runs every 15 minutes, so this caps those at 96 a day. */
export const CLOUD_VOLUME_AUDIT_SAMPLE_MS = 15 * 60_000;

type Queryable = Pick<PoolClient, "query">;

export interface CloudVolumeAuditEvent {
  volume_id: string;
  action: CloudVolumeAuditAction;
  status: "success" | "failure";
  actor_kind?: string;
  actor_account_id?: string | null;
  idempotency_key?: string;
  old_state?: string | null;
  new_state?: string | null;
  /** ids, counts and fixed classes only */
  details: Record<string, string | number | boolean | null | undefined>;
  /** record only if no event with this action was recorded for the volume
   * within CLOUD_VOLUME_AUDIT_SAMPLE_MS (periodic saves) */
  sampled?: boolean;
}

function cleanDetails(details: CloudVolumeAuditEvent["details"]) {
  const out: Record<string, string | number | boolean | null> = {};
  for (const [k, v] of Object.entries(details)) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

/** Append one audit row (the owner is the volume's, if the row still
 * exists). Throws if it can't be written. */
export async function recordCloudVolumeEvent(
  event: CloudVolumeAuditEvent,
  db: Queryable = getPool(),
): Promise<boolean> {
  const { rowCount } = await db.query(
    `INSERT INTO compute_resource_events (
       id, resource_kind, resource_id, owner_account_id, project_id,
       actor_account_id, actor_kind, action, idempotency_key, old_state,
       new_state, status, details, created_at)
     SELECT $1, 'cloud_volume', $2::uuid,
            (SELECT owner_account_id FROM compute_cloud_volumes WHERE id=$2::uuid),
            NULL, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, NOW()
      WHERE NOT $11::boolean OR NOT EXISTS (
        SELECT 1 FROM compute_resource_events
         WHERE resource_id=$2::uuid AND action=$5
           AND created_at > NOW() - ($12::int * interval '1 millisecond'))`,
    [
      randomUUID(),
      event.volume_id,
      event.actor_account_id ?? null,
      event.actor_kind ?? "worker",
      event.action,
      event.idempotency_key ?? `${event.action}:${randomUUID()}`,
      event.old_state ?? null,
      event.new_state ?? null,
      event.status,
      JSON.stringify(cleanDetails(event.details)),
      !!event.sampled,
      CLOUD_VOLUME_AUDIT_SAMPLE_MS,
    ],
  );
  return !!rowCount;
}

/** Like recordCloudVolumeEvent, for callers that must not fail when the
 * audit row can't be written (a save or restore already happened): logged
 * at error level instead. */
export async function recordCloudVolumeEventBestEffort(
  event: CloudVolumeAuditEvent,
): Promise<void> {
  try {
    await recordCloudVolumeEvent(event);
  } catch (err) {
    logger.error("cloud /home audit event not recorded", {
      volume_id: event.volume_id,
      action: event.action,
      err: `${(err as Error)?.message ?? err}`.slice(0, 300),
    });
  }
}
