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
) {
  // (billing metadata is an object or absent: anything else, an array
  //  included, would lose the named billing terms, so it is refused)
  const billing = (updates.metadata as any)?.billing;
  if (
    billing != null &&
    (typeof billing !== "object" || Array.isArray(billing))
  ) {
    throw new Error("a compute volume's billing metadata must be an object");
  }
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
  // Nor the volume's billing terms: its rate (with its pricing snapshot),
  // when its rate and funding took effect (rate_since, funding_since), which
  // rate its billing has applied (rate_applied_since), and a pending funding
  // switch (pending_funding_mode). Those are written only by their own
  // writers on the stored row (setComputeVolumeBillingRate,
  // markComputeVolumeTermsApplied, recordComputeVolumeFundingSwitch,
  // beginComputeVolumeFundingTransition); any snapshot write keeps the row's
  // values, exactly (nested nulls included).
  const termKeys = [
    "rate",
    "rate_since",
    "rate_applied_since",
    "funding_since",
    "pending_funding_mode",
    "pending_since",
  ];
  const storedTerms = termKeys
    .map(
      (key) =>
        `CASE WHEN COALESCE(metadata->'billing','{}'::jsonb) ? '${key}'
           THEN jsonb_build_object('${key}', metadata#>'{billing,${key}}')
           ELSE '{}'::jsonb END`,
    )
    .join(" || ");
  // (stripped from the incoming metadata whenever it has billing, even if
  //  the row has none of them yet: only their writers set them. Billing
  //  metadata that isn't an object, an array included, is refused before
  //  the write.)
  const terms = (i: number) =>
    `CASE WHEN COALESCE(metadata->'billing','{}'::jsonb) ?| array[${termKeys.map((k) => `'${k}'`).join(",")}]
              OR COALESCE($${i}::jsonb,'{}'::jsonb) ? 'billing'
       THEN jsonb_set(COALESCE($${i}::jsonb,'{}'::jsonb),'{billing}',
         (COALESCE($${i}::jsonb->'billing','{}'::jsonb) ${termKeys.map((k) => `- '${k}'`).join(" ")})
         || ${storedTerms},
         true)
       ELSE $${i}::jsonb END`;
  const assignments = entries.map(([key], index) =>
    key === "metadata"
      ? `metadata=CASE WHEN metadata#>'{billing,course_funding}' IS NOT NULL
        THEN jsonb_set(${terms(index + 2)},'{billing,course_funding}',metadata#>'{billing,course_funding}') ELSE ${terms(index + 2)} END`
      : key === "ready_at"
        ? `ready_at=COALESCE(ready_at,$${index + 2})`
        : `${key}=$${index + 2}`,
  );
  const lease = computeWorkLeaseSql(values.length + 2);
  const { rows } = await pool().query<ComputeVolumeRow>(
    `${lease.cte} UPDATE compute_volumes SET ${assignments.join(", ")}, updated_at=NOW()
     WHERE id=$1${lease.clause} RETURNING *`,
    [id, ...values, ...lease.values],
  );
  return requireFencedResourceUpdate(rows[0]);
}

/** A volume's rate (with its pricing snapshot), written on the stored row:
 * rate_since moves to now only when the rate or the snapshot differs from the
 * stored one (compared as numbers and as JSON), so a repeated request
 * changes nothing. Returns the row and whether the terms changed. */
export async function setComputeVolumeBillingRate(
  id: string,
  rate: Record<string, any>,
): Promise<{ volume: ComputeVolumeRow; changed: boolean } | undefined> {
  const { rows } = await pool().query(
    `WITH old AS (
       SELECT id,
              NOT (NULLIF(metadata#>>'{billing,rate,hourly_cost_usd}','')::numeric
                     IS NOT DISTINCT FROM NULLIF($2::jsonb->>'hourly_cost_usd','')::numeric
                   AND metadata#>'{billing,rate,pricing_snapshot}'
                     IS NOT DISTINCT FROM $2::jsonb->'pricing_snapshot') AS changed
         FROM compute_volumes WHERE id=$1 FOR UPDATE)
     UPDATE compute_volumes v
        SET metadata=COALESCE(v.metadata,'{}'::jsonb) || jsonb_build_object('billing',
              COALESCE(v.metadata->'billing','{}'::jsonb)
              || jsonb_build_object('rate',$2::jsonb)
              || CASE WHEN old.changed
                   THEN jsonb_build_object('rate_since',to_jsonb(clock_timestamp()))
                   ELSE '{}'::jsonb END),
            updated_at=NOW()
       FROM old WHERE v.id=old.id
     RETURNING v.*, old.changed AS terms_changed`,
    [id, JSON.stringify(rate)],
  );
  if (!rows[0]) return undefined;
  const { terms_changed, ...volume } = rows[0];
  return { volume: volume as ComputeVolumeRow, changed: !!terms_changed };
}

/** The volume's billing has applied the rate that took effect at
 * `rate_since` (a reconcile opened or kept the purchase for it): recorded
 * only if that is still the stored rate's start, so a newer rate stays
 * unapplied. */
export async function markComputeVolumeTermsApplied(
  id: string,
  rate_since: string,
): Promise<void> {
  await pool().query(
    `UPDATE compute_volumes
        SET metadata=COALESCE(metadata,'{}'::jsonb) || jsonb_build_object('billing',
              COALESCE(metadata->'billing','{}'::jsonb)
              || jsonb_build_object('rate_applied_since',$2::text)),
            updated_at=NOW()
      WHERE id=$1 AND metadata#>>'{billing,rate_since}' = $2`,
    [id, rate_since],
  );
}

/** A pending funding switch to `target` dropped (the switch failed before
 * it was recorded): only while that is still the pending target, so a later
 * switch can be requested. */
export async function clearComputeVolumePendingFundingMode(
  id: string,
  target: string,
): Promise<void> {
  // (fenced by the work lease: a stale attempt never clears it)
  const lease = computeWorkLeaseSql(3);
  await pool().query(
    `${lease.cte} UPDATE compute_volumes
        SET metadata=jsonb_set(jsonb_set(metadata,'{billing,pending_funding_mode}','null'::jsonb),
              '{billing,pending_since}','null'::jsonb),
            updated_at=NOW()
      WHERE id=$1 AND metadata#>>'{billing,pending_funding_mode}' = $2${lease.clause}`,
    [id, target, ...lease.values],
  );
}

/** A pending switch equal to the funding the volume already has is dropped
 * (after its billing is reconciled): only if that is still the pending
 * target, so a different pending request is kept. Fenced by the work
 * lease. */
export async function healComputeVolumeEqualModePending(
  id: string,
): Promise<void> {
  const lease = computeWorkLeaseSql(2);
  await pool().query(
    `${lease.cte} UPDATE compute_volumes
        SET metadata=jsonb_set(jsonb_set(metadata,'{billing,pending_funding_mode}','null'::jsonb),
              '{billing,pending_since}','null'::jsonb),
            updated_at=NOW()
      WHERE id=$1 AND metadata#>>'{billing,pending_funding_mode}' = funding_mode${lease.clause}`,
    [id, ...lease.values],
  );
}

/** Whether the volume's stored rate isn't yet applied to its billing. */
export function computeVolumeTermsUnapplied(volume: ComputeVolumeRow): boolean {
  const billing = (volume.metadata as any)?.billing;
  return (
    billing?.rate_since != null &&
    `${billing.rate_since}` !== `${billing.rate_applied_since ?? ""}`
  );
}

/** A funding switch, on the stored row, applied only if it is still the
 * pending request (billing.pending_funding_mode = funding_mode): the funding
 * mode, the time it took effect (funding_since: the new funding's purchase
 * starts then, on this run or any retry), and the pending switch cleared. A
 * request superseded meanwhile, or a volume deleted or being deleted, is
 * never switched (switched: false; no field of the row changes). No other
 * metadata is written. Fenced by the work lease. */
export async function recordComputeVolumeFundingSwitch(
  id: string,
  funding_mode: ComputeVolumeRow["funding_mode"],
  at: Date,
): Promise<{ volume: ComputeVolumeRow; switched: boolean }> {
  const lease = computeWorkLeaseSql(4);
  const { rows } = await pool().query(
    `${lease.cte ? `${lease.cte},` : "WITH"} old AS (
       SELECT id,
              (metadata#>>'{billing,pending_funding_mode}' = $2
               -- (never on a volume deleted or being deleted)
               AND deleted_at IS NULL
               AND desired_state IS DISTINCT FROM 'deleted') AS applies
         FROM compute_volumes WHERE id=$1 FOR UPDATE)
     UPDATE compute_volumes v
        SET funding_mode=CASE WHEN old.applies THEN $2 ELSE v.funding_mode END,
            billing_state=CASE WHEN old.applies THEN 'transitioning' ELSE v.billing_state END,
            billing_updated_at=CASE WHEN old.applies THEN $3::timestamptz ELSE v.billing_updated_at END,
            metadata=CASE WHEN old.applies
              THEN COALESCE(v.metadata,'{}'::jsonb) || jsonb_build_object('billing',
                COALESCE(v.metadata->'billing','{}'::jsonb) || jsonb_build_object(
                  'funding_mode',$2::text,
                  'pending_funding_mode',NULL,
                  'pending_since',NULL,
                  'funding_since',to_jsonb($3::timestamptz)))
              ELSE v.metadata END,
            updated_at=CASE WHEN old.applies THEN NOW() ELSE v.updated_at END
       FROM old WHERE v.id=old.id${lease.clause}
     RETURNING v.*, COALESCE(old.applies,false) AS switched`,
    [id, funding_mode, at, ...lease.values],
  );
  const row = requireFencedResourceUpdate(rows[0]);
  if (!row) throw new Error(`compute volume ${id} not found`);
  const { switched, ...volume } = row;
  return { volume: volume as ComputeVolumeRow, switched: !!switched };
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

/** Marks a funding switch as pending, only on a live volume: not deleted and
 * not being deleted, checked in the write itself (a delete can begin while
 * the request is being authorized), and with no switch to another target
 * already pending (one target at a time, until the switch is recorded).
 * Returns undefined, and nothing is written, otherwise. */
export async function beginComputeVolumeFundingTransition(
  id: string,
  pending_funding_mode: string,
): Promise<ComputeVolumeRow | undefined> {
  const { rows } = await pool().query<ComputeVolumeRow>(
    // (a request for the funding the volume already has leaves nothing
    //  pending, and drops an equal pending left behind; decided on the
    //  locked row. pending_since is when the request was first marked.)
    `UPDATE compute_volumes
     SET billing_state=CASE WHEN funding_mode = $2 THEN billing_state
                            ELSE 'transitioning' END,
         metadata=COALESCE(metadata,'{}'::jsonb) || jsonb_build_object(
           'billing',
           COALESCE(metadata->'billing','{}'::jsonb)
             || CASE WHEN funding_mode = $2
                  THEN jsonb_build_object('pending_funding_mode', NULL,
                                          'pending_since', NULL)
                  ELSE jsonb_build_object(
                    'pending_funding_mode', $2::text,
                    'pending_since', COALESCE(
                      CASE WHEN metadata#>>'{billing,pending_funding_mode}' = $2
                        THEN metadata#>'{billing,pending_since}' END,
                      to_jsonb(NOW())))
                END),
         updated_at=NOW()
     WHERE id=$1 AND deleted_at IS NULL
       AND desired_state IS DISTINCT FROM 'deleted'
       AND COALESCE(metadata#>>'{billing,pending_funding_mode}', $2) = $2
     RETURNING *`,
    [id, pending_funding_mode],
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
}) {
  await pool().query(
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
