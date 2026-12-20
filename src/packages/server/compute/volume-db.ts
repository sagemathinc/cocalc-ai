/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { randomUUID } from "node:crypto";
import getPool from "@cocalc/database/pool";
import { COMPUTE_VOLUME_V2_SQL } from "./contract";
import { enqueueComputeWork } from "./db";
import type { ComputeVolumeRow } from "./types";
import { computeWorkLeaseSql, requireFencedResourceUpdate } from "./work-lease";
import {
  PROVIDER_PENDING_KEY,
  UNKNOWN_CREATE_OUTCOME_STATE,
} from "./retryable-error";

const pool = () => getPool();

type NewVolume = Omit<
  ComputeVolumeRow,
  | "created_at"
  | "updated_at"
  | "ready_at"
  | "resized_at"
  | "detached_at"
  | "deleted_at"
>;

export async function insertComputeVolume(
  row: NewVolume,
  maxPerAccount: number,
): Promise<ComputeVolumeRow> {
  const client = await pool().connect();
  try {
    await client.query("BEGIN");
    const existing = await client.query<ComputeVolumeRow>(
      `SELECT * FROM compute_volumes
       WHERE owner_account_id=$1 AND idempotency_key=$2
         AND ${COMPUTE_VOLUME_V2_SQL}
       ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
      [row.owner_account_id, row.idempotency_key],
    );
    if (existing.rows[0]) {
      await client.query("COMMIT");
      return existing.rows[0];
    }
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtextextended('compute-volume-admission', 0))",
    );
    const { rows: countRows } = await client.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM compute_volumes
       WHERE owner_account_id=$1 AND deleted_at IS NULL
         AND ${COMPUTE_VOLUME_V2_SQL}`,
      [row.owner_account_id],
    );
    const count = Number(countRows[0]?.count ?? 0);
    if (count >= maxPerAccount) {
      throw new Error(
        `managed compute volume account limit reached (${count}/${maxPerAccount})`,
      );
    }
    const collision = await client.query(
      `SELECT id FROM compute_volumes
       WHERE owner_account_id=$1 AND name=$2 AND deleted_at IS NULL
         AND ${COMPUTE_VOLUME_V2_SQL}
       LIMIT 1 FOR UPDATE`,
      [row.owner_account_id, row.name],
    );
    if (collision.rowCount) {
      throw new Error(`compute volume name '${row.name}' is already in use`);
    }
    const { rows } = await client.query<ComputeVolumeRow>(
      `INSERT INTO compute_volumes (
         id, name, owner_account_id, owning_bay_id, project_id, provider, region, zone,
         role, funding_mode, provider_spec, disk_type, filesystem, size_gb,
         desired_size_gb, effective_size_gb, provider_disk_id,
         state, desired_state, attached_vm_id, attachment_generation,
         attachment_state, created_at, updated_at, monthly_price_per_gb,
         authorized_monthly_cost, billing_state, idempotency_key, error, metadata
       ) VALUES (
         $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,
         $19,$20,$21,$22,NOW(),NOW(),$23,$24,$25,$26,$27,$28
       ) RETURNING *`,
      [
        row.id,
        row.name,
        row.owner_account_id,
        row.owning_bay_id,
        row.project_id ?? null,
        row.provider,
        row.region,
        row.zone,
        row.role,
        row.funding_mode,
        row.provider_spec,
        row.disk_type,
        row.filesystem,
        row.size_gb,
        row.desired_size_gb,
        row.effective_size_gb,
        row.provider_disk_id,
        row.state,
        row.desired_state,
        row.attached_vm_id ?? null,
        row.attachment_generation,
        row.attachment_state,
        row.monthly_price_per_gb,
        row.authorized_monthly_cost,
        row.billing_state,
        row.idempotency_key,
        row.error ?? null,
        row.metadata,
      ],
    );
    await client.query("COMMIT");
    return rows[0];
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

export async function getComputeVolumeById(id: string) {
  const { rows } = await pool().query<ComputeVolumeRow>(
    "SELECT * FROM compute_volumes WHERE id=$1",
    [id],
  );
  return rows[0];
}

export async function resolveOwnedComputeVolume(opts: {
  owner_account_id: string;
  id_or_name: string;
  include_deleted?: boolean;
}) {
  const deletedClause = opts.include_deleted ? "" : "AND deleted_at IS NULL";
  const { rows } = await pool().query<ComputeVolumeRow>(
    `SELECT * FROM compute_volumes
     WHERE owner_account_id=$1 AND (id::text=$2 OR name=$2) ${deletedClause}
       AND ${COMPUTE_VOLUME_V2_SQL}
     ORDER BY created_at DESC LIMIT 1`,
    [opts.owner_account_id, opts.id_or_name],
  );
  return rows[0];
}

export async function resolveProjectComputeVolume(opts: {
  project_id: string;
  id_or_name: string;
  include_deleted?: boolean;
}) {
  const deletedClause = opts.include_deleted ? "" : "AND deleted_at IS NULL";
  const { rows } = await pool().query<ComputeVolumeRow>(
    `SELECT * FROM compute_volumes
     WHERE project_id=$1 AND (id::text=$2 OR name=$2) ${deletedClause}
       AND ${COMPUTE_VOLUME_V2_SQL}
     ORDER BY created_at DESC LIMIT 2`,
    [opts.project_id, opts.id_or_name],
  );
  if (rows.length > 1) {
    throw new Error(
      `compute volume name '${opts.id_or_name}' is ambiguous in this project; use its UUID`,
    );
  }
  return rows[0];
}

export async function listOwnedComputeVolumes(opts: {
  owner_account_id: string;
  project_id?: string;
  include_deleted?: boolean;
}) {
  const params: any[] = [opts.owner_account_id];
  let projectClause = "";
  if (opts.project_id) {
    params.push(opts.project_id);
    projectClause = `AND project_id=$${params.length}`;
  }
  const deletedClause = opts.include_deleted ? "" : "AND deleted_at IS NULL";
  const { rows } = await pool().query<ComputeVolumeRow>(
    `SELECT * FROM compute_volumes
     WHERE owner_account_id=$1 ${projectClause} ${deletedClause}
       AND ${COMPUTE_VOLUME_V2_SQL}
     ORDER BY created_at DESC`,
    params,
  );
  return rows;
}

export async function listProjectComputeVolumes(opts: {
  project_id: string;
  include_deleted?: boolean;
}) {
  const deletedClause = opts.include_deleted ? "" : "AND deleted_at IS NULL";
  const { rows } = await pool().query<ComputeVolumeRow>(
    `SELECT * FROM compute_volumes
     WHERE project_id=$1 ${deletedClause}
       AND ${COMPUTE_VOLUME_V2_SQL}
     ORDER BY created_at DESC`,
    [opts.project_id],
  );
  return rows;
}

export async function listComputeVolumesForInventory() {
  const { rows } = await pool().query<ComputeVolumeRow>(
    `SELECT * FROM compute_volumes
      WHERE deleted_at IS NULL
      ORDER BY created_at`,
  );
  return rows;
}

export async function updateComputeVolume(
  id: string,
  updates: Partial<ComputeVolumeRow>,
  opts: {
    /** "not-deleted": only while the row isn't deleted (deleted_at null);
     * "live": nor being deleted (desired_state not 'deleted'). The row is
     * left as it is, and undefined returned, otherwise. */
    fence?: "not-deleted" | "live";
    /** the pending record dropped in this same write (the volume is ready:
     * resolved) */
    dropProviderPending?: boolean;
  } = {},
) {
  const allowed = new Set([
    "project_id",
    "size_gb",
    "desired_size_gb",
    "effective_size_gb",
    "funding_mode",
    "state",
    "desired_state",
    "attached_vm_id",
    "attachment_state",
    "ready_at",
    "resized_at",
    "detached_at",
    "deleted_at",
    "monthly_price_per_gb",
    "authorized_monthly_cost",
    "billing_state",
    "billing_updated_at",
    "error",
    "metadata",
  ]);
  const entries = Object.entries(updates).filter(([key]) => allowed.has(key));
  if (!entries.length) return await getComputeVolumeById(id);
  const values = entries.map(([, value]) => value);
  // Provider observations must not overwrite a concurrently renewed funding
  // binding or metering checkpoint carried in an older metadata snapshot.
  // The explicit deletion marker (delete_requested_by) is server-owned:
  // written only by markComputeVolumeDeleteRequested and account deletion,
  // never taken from a snapshot (the row's value is kept). So is the record
  // of a provider state still pending (provider_pending): set and cleared
  // only by setComputeVolumeProviderPending / clearComputeVolumeProviderPending.
  // So is the record of the last provider create attempt
  // (provider_create_attempt), written before every provider create and
  // dropped with the pending record when the volume is ready, and the record
  // of any positive provider report (provider_seen,
  // recordComputeVolumeProviderSeen), dropped likewise.
  const kept = (key: string) =>
    opts.dropProviderPending
      ? "NULL::jsonb"
      : `compute_volumes.metadata->'${key}'`;
  const incoming = (i: number) =>
    `((COALESCE($${i}::jsonb,'{}'::jsonb) - 'delete_requested_by' - 'provider_pending' - 'provider_create_attempt' - 'provider_seen')
      || jsonb_strip_nulls(jsonb_build_object(
           'delete_requested_by', compute_volumes.metadata->'delete_requested_by',
           'provider_pending', ${kept("provider_pending")},
           'provider_create_attempt', ${kept("provider_create_attempt")},
           'provider_seen', ${kept("provider_seen")})))`;
  const assignments = entries.map(([key], index) =>
    key === "metadata"
      ? `metadata=CASE WHEN metadata#>'{billing,course_funding}' IS NOT NULL
        THEN jsonb_set(${incoming(index + 2)},'{billing,course_funding}',metadata#>'{billing,course_funding}') ELSE ${incoming(index + 2)} END`
      : key === "ready_at"
        ? `ready_at=COALESCE(ready_at,$${index + 2})`
        : `${key}=$${index + 2}`,
  );
  const lease = computeWorkLeaseSql(values.length + 2);
  const fence =
    opts.fence == null
      ? ""
      : opts.fence === "live"
        ? " AND deleted_at IS NULL AND desired_state <> 'deleted'"
        : " AND deleted_at IS NULL";
  const { rows } = await pool().query<ComputeVolumeRow>(
    `${lease.cte} UPDATE compute_volumes SET ${assignments.join(", ")}, updated_at=NOW()
     WHERE id=$1${fence}${lease.clause} RETURNING *`,
    [id, ...values, ...lease.values],
  );
  if (!rows[0] && fence) {
    // (the deletion fence, not the lease, refused it: undefined, as for any
    //  write that doesn't apply)
    const { rows: fenced } = await pool().query(
      `SELECT 1 FROM compute_volumes WHERE id=$1 AND NOT (TRUE${fence})`,
      [id],
    );
    if (fenced.length) return undefined;
  }
  return requireFencedResourceUpdate(rows[0]);
}

/** An explicit deletion of a compute volume (its owner's deleteVolume):
 * the intent and its marker in one statement on the current row, so the
 * revert of deletions the system decided before stop-first
 * (revertLegacySystemVolumeDeletions) never undoes it. The first marker
 * stays. */
export async function markComputeVolumeDeleteRequested(
  id: string,
  requested_by: string,
): Promise<ComputeVolumeRow | undefined> {
  const { rows } = await pool().query<ComputeVolumeRow>(
    `UPDATE compute_volumes
        SET desired_state='deleted', state='deleting', error=NULL,
            metadata=jsonb_set(COALESCE(metadata,'{}'::jsonb), '{delete_requested_by}',
              COALESCE(metadata->'delete_requested_by', to_jsonb($2::text))),
            updated_at=NOW()
      WHERE id=$1 AND deleted_at IS NULL
      RETURNING *`,
    [id, requested_by],
  );
  return rows[0];
}

export async function detachComputeVolumeFromVm(vmId: string) {
  const { rows } = await pool().query<ComputeVolumeRow>(
    `UPDATE compute_volumes
     SET attached_vm_id=NULL, attachment_state='detached', detached_at=NOW(),
         updated_at=NOW()
     WHERE attached_vm_id=$1 AND deleted_at IS NULL RETURNING *`,
    [vmId],
  );
  return rows[0];
}

export async function appendComputeVolumeEvent(opts: {
  volume: ComputeVolumeRow;
  actor_account_id?: string;
  actor_kind: string;
  action: string;
  idempotency_key: string;
  old_state?: string;
  new_state?: string;
  status: string;
  details?: Record<string, any>;
  /** in this client's open transaction (e.g. with the change it records) */
  db?: { query: (sql: string, params?: any[]) => Promise<any> };
}) {
  await (opts.db ?? pool()).query(
    `INSERT INTO compute_resource_events (
       id, resource_kind, resource_id, owner_account_id, project_id,
       actor_account_id, actor_kind, action, idempotency_key, old_state,
       new_state, status, details, created_at
     ) VALUES ($1,'volume',$2,$3,NULL,$4,$5,$6,$7,$8,$9,$10,$11,NOW())`,
    [
      randomUUID(),
      opts.volume.id,
      opts.volume.owner_account_id,
      opts.actor_account_id ?? null,
      opts.actor_kind,
      opts.action,
      opts.idempotency_key,
      opts.old_state ?? null,
      opts.new_state ?? null,
      opts.status,
      opts.details ?? {},
    ],
  );
}

export async function enqueueComputeVolumeReconciliation(limit = 100) {
  const { rows } = await pool().query<{ id: string }>(
    `SELECT id FROM compute_volumes
     WHERE deleted_at IS NULL AND ${COMPUTE_VOLUME_V2_SQL}
     ORDER BY updated_at ASC LIMIT $1`,
    [limit],
  );
  for (const { id } of rows) {
    await enqueueComputeWork({
      resource_kind: "volume",
      resource_id: id,
      action: "reconcile_volume",
      idempotency_key: `reconcile-volume:${id}:${Date.now()}`,
    });
  }
  return rows.length;
}

/** Record a provider state still pending for the volume (its single key, on
 * the current row). For a create, only while the volume isn't ready: a
 * stale or reclaimed worker never marks a ready volume. */
/** A positive report by the provider of a volume that may be this row's (by
 * name or recorded id), in any state: kept on the row (provider_seen) until
 * the volume is ready, through every retry and snapshot write, so a
 * settlement refuses it. Server-owned and lease-fenced, like the pending
 * record; never on a row that is ready or deleted. The first report's time
 * is kept (first_at). */
export async function recordComputeVolumeProviderSeen(
  id: string,
  seen: { state: string; id?: string; name?: string; at: string },
): Promise<boolean> {
  const lease = computeWorkLeaseSql(3);
  const { rowCount } = await pool().query(
    `${lease.cte} UPDATE compute_volumes
        SET metadata=jsonb_set(COALESCE(metadata,'{}'::jsonb),'{provider_seen}',
              $2::jsonb || jsonb_build_object('first_at',
                COALESCE(metadata#>'{provider_seen,first_at}', $2::jsonb->'at')),
              true),
            updated_at=NOW()
      WHERE id=$1 AND deleted_at IS NULL AND ready_at IS NULL${lease.clause}`,
    [id, JSON.stringify(seen), ...lease.values],
  );
  return (rowCount ?? 0) > 0;
}

export async function setComputeVolumeProviderPending(
  id: string,
  marker: { state: string; since: string; last_seen: string; op: string },
  opts: { onlyIfNotReady: boolean },
): Promise<boolean> {
  // (fenced by the current work lease, like updateComputeVolume: a stale
  //  attempt writes nothing)
  // An unknown create outcome never replaces a state the provider reported
  // (e.g. "creating"), checked on the stored row: that report is kept as it
  // is, with its own start (so its deadline), and only last_seen moves. Only
  // an unknown record is ever dropped when the next create is sent (see
  // recordComputeVolumeCreateAttempt), so a provider's report stays until
  // the volume is ready.
  const lease = computeWorkLeaseSql(4);
  const { rowCount } = await pool().query(
    `${lease.cte} UPDATE compute_volumes
        SET metadata=jsonb_set(COALESCE(metadata,'{}'::jsonb),'{${PROVIDER_PENDING_KEY}}',
              CASE WHEN $2::jsonb->>'state' = $3
                    AND COALESCE(metadata#>>'{${PROVIDER_PENDING_KEY},state}','') NOT IN ('', $3)
                THEN (metadata->'${PROVIDER_PENDING_KEY}')
                     || jsonb_build_object('last_seen', $2::jsonb->'last_seen')
                ELSE $2::jsonb END,
              true),
            updated_at=NOW()
      WHERE id=$1 AND deleted_at IS NULL${opts.onlyIfNotReady ? " AND ready_at IS NULL" : ""}${lease.clause}`,
    [id, JSON.stringify(marker), UNKNOWN_CREATE_OUTCOME_STATE, ...lease.values],
  );
  return (rowCount ?? 0) > 0;
}

/** The pending state is resolved (the volume is ready): its record dropped. */
export async function clearComputeVolumeProviderPending(
  id: string,
): Promise<void> {
  const lease = computeWorkLeaseSql(2);
  await pool().query(
    `${lease.cte} UPDATE compute_volumes
        SET metadata=metadata - 'provider_pending', updated_at=NOW()
      WHERE id=$1 AND metadata ? 'provider_pending'${lease.clause}`,
    [id, ...lease.values],
  );
}

/** A volume's billing enforcement state, patched on the current row: no
 * other metadata is rewritten (the provider's record, a pending state). */
export async function setComputeVolumeBillingEnforcement(
  id: string,
  enforcement: Record<string, any>,
): Promise<void> {
  await pool().query(
    `UPDATE compute_volumes
        SET metadata=COALESCE(metadata,'{}'::jsonb) || jsonb_build_object('billing',
              COALESCE(metadata->'billing','{}'::jsonb) || jsonb_build_object('enforcement',$2::jsonb)),
            updated_at=NOW()
      WHERE id=$1`,
    [id, JSON.stringify(enforcement)],
  );
}

/** Record, on its own key, that a create of the volume is being sent to the
 * provider now: called immediately before the create itself, never on an
 * ensure that only looks up, adopts or defers (so a deferral can't keep
 * moving its own window). Its outcome is unknown until the volume is ready
 * (the ready write drops this) or a provider read after it finds nothing
 * (see settleNeverCreatedComputeVolume). A deferral's pending record (state
 * UNKNOWN_CREATE_OUTCOME_STATE) ends here, in the same write. Fenced by the
 * work lease. */
export async function recordComputeVolumeCreateAttempt(
  id: string,
): Promise<boolean> {
  // (false: not recorded, so the create must not be sent: the work's lease
  //  is lost, or the volume is deleted or being deleted)
  const lease = computeWorkLeaseSql(3);
  const { rows } = await pool().query(
    `${lease.cte} UPDATE compute_volumes
        SET metadata=jsonb_set(
              CASE WHEN metadata#>>'{${PROVIDER_PENDING_KEY},state}'=$2
                 AND metadata#>>'{${PROVIDER_PENDING_KEY},op}'='create'
                THEN metadata - '${PROVIDER_PENDING_KEY}'
                ELSE COALESCE(metadata,'{}'::jsonb) END,
              '{provider_create_attempt}',
              jsonb_build_object('op','create','at',to_jsonb(clock_timestamp())),true),
            updated_at=NOW()
      WHERE id=$1 AND deleted_at IS NULL
        AND desired_state IS DISTINCT FROM 'deleted'${lease.clause}
      RETURNING id`,
    [id, UNKNOWN_CREATE_OUTCOME_STATE, ...lease.values],
  );
  return rows.length > 0;
}
