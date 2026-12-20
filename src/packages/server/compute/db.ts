/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { randomBytes, randomUUID } from "node:crypto";
import getPool from "@cocalc/database/pool";
import { managedComputeProviderIdsWhere } from "@cocalc/util/compute-vm-providers";
import { COMPUTE_VM_V2_SQL } from "./contract";
import { computeVmDnsLabelPrefix } from "./resource-names";
import { scheduledStopLockKey } from "./vm-lock";
import type {
  ComputeVmInstanceTimingRow,
  ComputeVmRow,
  ComputeVolumeRow,
  ComputeWorkRow,
} from "./types";
import {
  ComputeWorkLeaseLostError,
  computeWorkLeaseSql,
  currentComputeWorkLease,
  markCurrentComputeWorkLeaseLost,
  requireFencedResourceUpdate,
} from "./work-lease";

const pool = () => getPool();
const MAX_COMPUTE_VM_SSH_KEYS = 32;
const MAX_COMPUTE_VM_SSH_KEY_METADATA_BYTES = 128 * 1024;

function sameProviderLocation(
  left: Pick<ComputeVmRow | ComputeVolumeRow, "provider" | "region" | "zone">,
  right: Pick<ComputeVmRow | ComputeVolumeRow, "provider" | "region" | "zone">,
): boolean {
  return (
    left.provider === right.provider &&
    left.region === right.region &&
    (left.zone ?? null) === (right.zone ?? null)
  );
}

export async function allocateComputeVmPublicHostname(
  dns: string,
  generateLabel = () =>
    `${computeVmDnsLabelPrefix()}${randomBytes(16).toString("hex")}`,
): Promise<string> {
  const hostname = `${dns ?? ""}`
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/+$/, "");
  if (!hostname || !/^[a-z0-9.-]+$/.test(hostname)) {
    throw new Error("managed compute public DNS hostname is not configured");
  }
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const label = generateLabel().trim().toLowerCase();
    if (!new RegExp(`^${computeVmDnsLabelPrefix()}[a-f0-9]{32}$`).test(label)) {
      throw new Error("invalid managed compute public DNS label");
    }
    const candidate = `${label}.${hostname}`;
    const { rows } = await pool().query(
      "SELECT 1 FROM compute_vms WHERE public_hostname=$1 LIMIT 1",
      [candidate],
    );
    if (!rows.length) return candidate;
  }
  throw new Error("unable to allocate a unique managed compute hostname");
}

export async function insertComputeVm(
  row: Omit<
    ComputeVmRow,
    "created_at" | "updated_at" | "ready_at" | "stopped_at" | "deleted_at"
  >,
  limits?: {
    max_active_per_account: number;
    max_active_total: number;
  },
  /** serialized with the starts in the same quota pool (scheduled-stop.ts
   * ComputeQuotaAdmission) */
  quotaAdmission?: {
    lock_key: string;
    check: () => Promise<void>;
  },
): Promise<ComputeVmRow> {
  const client = await pool().connect();
  try {
    await client.query("BEGIN");
    const existing = await client.query<ComputeVmRow>(
      `SELECT * FROM compute_vms
       WHERE owner_account_id=$1 AND idempotency_key=$2
         AND ${COMPUTE_VM_V2_SQL}
       ORDER BY created_at DESC LIMIT 1
       FOR UPDATE`,
      [row.owner_account_id, row.idempotency_key],
    );
    if (existing.rows[0]) {
      await client.query("COMMIT");
      return existing.rows[0];
    }
    if (limits) {
      // Serialize admission so concurrent creates cannot independently pass
      // the same project or site-wide capacity check.
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('compute-vm-admission', 0))",
      );
      const { rows: accountRows } = await client.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM compute_vms
         WHERE owner_account_id=$1 AND deleted_at IS NULL
           AND ${COMPUTE_VM_V2_SQL}`,
        [row.owner_account_id],
      );
      const { rows: totalRows } = await client.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM compute_vms
         WHERE deleted_at IS NULL AND ${COMPUTE_VM_V2_SQL}`,
      );
      const accountCount = Number(accountRows[0]?.count ?? 0);
      const totalCount = Number(totalRows[0]?.count ?? 0);
      if (accountCount >= limits.max_active_per_account) {
        throw new Error(
          `managed compute VM account limit reached (${accountCount}/${limits.max_active_per_account})`,
        );
      }
      if (totalCount >= limits.max_active_total) {
        throw new Error(
          `managed compute VM site limit reached (${totalCount}/${limits.max_active_total})`,
        );
      }
    }
    const collision = await client.query(
      `SELECT id FROM compute_vms
       WHERE owner_account_id=$1 AND name=$2 AND deleted_at IS NULL
         AND ${COMPUTE_VM_V2_SQL}
       LIMIT 1 FOR UPDATE`,
      [row.owner_account_id, row.name],
    );
    if (collision.rowCount) {
      throw new Error(`compute VM name '${row.name}' is already in use`);
    }
    if (quotaAdmission) {
      // last, after this transaction's row locks: a start holds its VM's
      // row lock while it waits for this one
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
        quotaAdmission.lock_key,
      ]);
      await quotaAdmission.check();
    }
    const { rows } = await client.query<ComputeVmRow>(
      `INSERT INTO compute_vms (
         id, name, owner_account_id, owning_bay_id, project_id, provider,
         operating_system, operating_system_version, os_license_hourly_price,
         region, zone, architecture, machine_type, cpu, ram_gb, gpu_type,
         gpu_count, provider_spec, funding_mode, desired_pricing_model,
         effective_pricing_model, boot_disk_gb, boot_disk_id, state,
         home_volume_id, desired_state, instance_generation,
         provider_instance_id, public_address_id, public_address_state,
         public_ip, public_hostname, dns_record_id, dns_state, dns_error,
         public_ports, ssh_user, ssh_public_key, created_at,
         updated_at, expires_at, bootstrap_revision,
         observed_bootstrap_revision, public_port_policy_revision,
         allow_on_demand_fallback, authorized_fallback_hours,
         spot_hourly_price, on_demand_hourly_price, authorized_cost,
         accrued_cost, billing_state, spot_recovery_policy,
         spot_recovery_state, idempotency_key, error, metadata,
         stop_at, stop_after_minutes, stop_generation
       ) VALUES (
         $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,
         $20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35,$36,
         $37,$38,NOW(),NOW(),$39,$40,$41,$42,$43,$44,$45,$46,$47,$48,$49,$50,
         $51,$52,$53,$54,$55,$56,$57
       ) RETURNING *`,
      [
        row.id,
        row.name,
        row.owner_account_id,
        row.owning_bay_id,
        row.project_id ?? null,
        row.provider,
        row.operating_system,
        row.operating_system_version,
        row.os_license_hourly_price,
        row.region,
        row.zone,
        row.architecture,
        row.machine_type,
        row.cpu,
        row.ram_gb,
        row.gpu_type ?? null,
        row.gpu_count,
        row.provider_spec,
        row.funding_mode,
        row.desired_pricing_model,
        row.effective_pricing_model,
        row.boot_disk_gb,
        row.boot_disk_id,
        row.state,
        row.home_volume_id ?? null,
        row.desired_state,
        row.instance_generation,
        row.provider_instance_id,
        row.public_address_id ?? null,
        row.public_address_state,
        row.public_ip ?? null,
        row.public_hostname,
        row.dns_record_id ?? null,
        row.dns_state,
        row.dns_error ?? null,
        row.public_ports,
        row.ssh_user,
        row.ssh_public_key,
        row.expires_at,
        row.bootstrap_revision,
        row.observed_bootstrap_revision ?? null,
        row.public_port_policy_revision,
        row.allow_on_demand_fallback,
        row.authorized_fallback_hours,
        row.spot_hourly_price,
        row.on_demand_hourly_price,
        row.authorized_cost,
        row.accrued_cost,
        row.billing_state,
        row.spot_recovery_policy,
        row.spot_recovery_state,
        row.idempotency_key,
        row.error ?? null,
        row.metadata,
        row.stop_at ?? null,
        row.stop_after_minutes ?? null,
        row.stop_generation ?? 0,
      ],
    );
    if (row.home_volume_id) {
      const { rows: volumes } = await client.query<ComputeVolumeRow>(
        `SELECT * FROM compute_volumes
         WHERE id=$1 AND owner_account_id=$2 AND deleted_at IS NULL
         FOR UPDATE`,
        [row.home_volume_id, row.owner_account_id],
      );
      const volume = volumes[0];
      if (!volume) throw new Error("compute volume not found or access denied");
      (await import("./funding/volume-funding")).assertCourseVolumeAttachable(
        volume,
      );
      if (
        volume.metadata?.billing?.course_funding &&
        row.metadata?.expected_home_volume_funding_version !==
          volume.metadata.billing.course_funding.funding_epoch
      )
        throw new Error(
          "Home volume funding changed during attachment admission",
        );
      if (!sameProviderLocation(volume, row)) {
        throw new Error(
          "compute volume and VM must use the same provider location",
        );
      }
      const initialProvisioning =
        volume.ready_at == null &&
        (volume.state === "requested" || volume.state === "provisioning");
      if (
        volume.desired_state !== "ready" ||
        (volume.state !== "ready" && !initialProvisioning)
      ) {
        throw new Error(`compute volume is not ready (state=${volume.state})`);
      }
      if (volume.attached_vm_id && volume.attached_vm_id !== row.id) {
        throw new Error("compute volume is already reserved by another VM");
      }
      await client.query(
        `UPDATE compute_volumes
         SET attached_vm_id=$2, attachment_state='reserved',
             attachment_generation=attachment_generation+1, updated_at=NOW()
         WHERE id=$1`,
        [volume.id, row.id],
      );
    }
    await client.query("COMMIT");
    return rows[0];
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

export async function getComputeVmById(id: string) {
  const { rows } = await pool().query<ComputeVmRow>(
    "SELECT * FROM compute_vms WHERE id=$1",
    [id],
  );
  return rows[0];
}

export async function resolveOwnedComputeVm(opts: {
  owner_account_id: string;
  id_or_name: string;
  include_deleted?: boolean;
}) {
  const deletedClause = opts.include_deleted ? "" : "AND deleted_at IS NULL";
  const { rows } = await pool().query<ComputeVmRow>(
    `SELECT * FROM compute_vms
     WHERE owner_account_id=$1
       AND (id::text=$2 OR name=$2)
       AND ${COMPUTE_VM_V2_SQL}
       ${deletedClause}
     ORDER BY created_at DESC LIMIT 1`,
    [opts.owner_account_id, opts.id_or_name],
  );
  return rows[0];
}

export async function resolveProjectComputeVm(opts: {
  project_id: string;
  id_or_name: string;
  include_deleted?: boolean;
}) {
  const deletedClause = opts.include_deleted ? "" : "AND deleted_at IS NULL";
  const { rows } = await pool().query<ComputeVmRow>(
    `SELECT vm.* FROM compute_vms vm
     WHERE (
         EXISTS (
           SELECT 1 FROM compute_vm_project_access access
            WHERE access.vm_id=vm.id AND access.project_id=$1
              AND access.revoked_at IS NULL
         )
         OR (
           vm.project_id=$1
           AND NOT EXISTS (
             SELECT 1 FROM compute_vm_project_access any_access
              WHERE any_access.vm_id=vm.id
           )
         )
       )
       AND (vm.id::text=$2 OR vm.name=$2)
       AND ${COMPUTE_VM_V2_SQL}
       ${deletedClause.replaceAll("deleted_at", "vm.deleted_at")}
     ORDER BY vm.created_at DESC LIMIT 2`,
    [opts.project_id, opts.id_or_name],
  );
  if (rows.length > 1) {
    throw new Error(
      `compute VM name '${opts.id_or_name}' is ambiguous in this project; use its UUID`,
    );
  }
  return rows[0];
}

export async function listOwnedComputeVms(opts: {
  owner_account_id: string;
  project_id?: string;
  include_deleted?: boolean;
}) {
  const params: any[] = [opts.owner_account_id];
  let projectClause = "";
  if (opts.project_id) {
    params.push(opts.project_id);
    projectClause = `AND (
      EXISTS (
        SELECT 1 FROM compute_vm_project_access access
         WHERE access.vm_id=vm.id AND access.project_id=$${params.length}
           AND access.revoked_at IS NULL
      )
      OR (
        vm.project_id=$${params.length}
        AND NOT EXISTS (
          SELECT 1 FROM compute_vm_project_access any_access
           WHERE any_access.vm_id=vm.id
        )
      )
    )`;
  }
  const deletedClause = opts.include_deleted ? "" : "AND deleted_at IS NULL";
  const { rows } = await pool().query<ComputeVmRow>(
    `SELECT vm.* FROM compute_vms vm
     WHERE vm.owner_account_id=$1 ${projectClause} ${deletedClause.replaceAll("deleted_at", "vm.deleted_at")}
       AND ${COMPUTE_VM_V2_SQL}
     ORDER BY vm.created_at DESC`,
    params,
  );
  return rows;
}

export async function listProjectComputeVms(opts: {
  project_id: string;
  include_deleted?: boolean;
}) {
  const deletedClause = opts.include_deleted ? "" : "AND deleted_at IS NULL";
  const { rows } = await pool().query<ComputeVmRow>(
    `SELECT vm.* FROM compute_vms vm
     WHERE (
         EXISTS (
           SELECT 1 FROM compute_vm_project_access access
            WHERE access.vm_id=vm.id AND access.project_id=$1
              AND access.revoked_at IS NULL
         )
         OR (
           vm.project_id=$1
           AND NOT EXISTS (
             SELECT 1 FROM compute_vm_project_access any_access
              WHERE any_access.vm_id=vm.id
           )
         )
       ) ${deletedClause.replaceAll("deleted_at", "vm.deleted_at")}
       AND ${COMPUTE_VM_V2_SQL}
     ORDER BY vm.created_at DESC`,
    [opts.project_id],
  );
  return rows;
}

export async function listComputeVmsForBillingEnforcement() {
  const { rows } = await pool().query<ComputeVmRow>(
    `SELECT * FROM compute_vms
      WHERE deleted_at IS NULL
        AND desired_state <> 'deleted'
        AND ${COMPUTE_VM_V2_SQL}
      ORDER BY owner_account_id, created_at`,
  );
  return rows;
}

export async function listComputeVmsForInventory() {
  const { rows } = await pool().query<ComputeVmRow>(
    `SELECT * FROM compute_vms
      WHERE deleted_at IS NULL
      ORDER BY created_at`,
  );
  return rows;
}

export async function listComputeVmsForEgressMetering() {
  const { rows } = await pool().query<ComputeVmRow>(
    `SELECT * FROM compute_vms
      WHERE (
          deleted_at IS NULL
          OR COALESCE((metadata#>>'{billing,egress,finalized}')::boolean, FALSE) IS NOT TRUE
        )
        AND ${COMPUTE_VM_V2_SQL}
      ORDER BY created_at`,
  );
  return rows;
}

export async function updateComputeVmEgressMetadata(
  id: string,
  egress: Record<string, unknown>,
): Promise<ComputeVmRow | undefined> {
  const { rows } = await pool().query<ComputeVmRow>(
    `UPDATE compute_vms
        SET metadata=jsonb_set(
              COALESCE(metadata, '{}'::jsonb),
              '{billing}',
              COALESCE(metadata->'billing', '{}'::jsonb) ||
                jsonb_build_object('egress', $2::jsonb),
              true
            ),
            updated_at=NOW()
      WHERE id=$1
      RETURNING *`,
    [id, egress],
  );
  return rows[0];
}

export async function updateComputeVmProviderObservation(
  id: string,
  observation: Record<string, unknown>,
): Promise<ComputeVmRow | undefined> {
  const lease = computeWorkLeaseSql(3);
  const { rows } = await pool().query<ComputeVmRow>(
    `${lease.cte} UPDATE compute_vms
        SET metadata=jsonb_set(
              COALESCE(metadata, '{}'::jsonb),
              '{provider_observation}',
              COALESCE(metadata->'provider_observation', '{}'::jsonb) || $2::jsonb,
              true
            ),
            updated_at=NOW()
      WHERE id=$1${lease.clause}
      RETURNING *`,
    [id, observation, ...lease.values],
  );
  return requireFencedResourceUpdate(rows[0]);
}

/** The stop of a VM whose stop deletes its boot disk deleted the
 * instance, but not yet the disk (metadata.stop_cleanup_pending): recorded
 * with the server's address cleared, in one statement, so a retry never
 * saves from a dead host and nothing marks the VM stopped, moves or starts
 * it until the disk is gone (clearComputeVmBootDiskId). */
export async function markComputeVmStopCleanupPending(
  id: string,
  pending: ComputeVmStopCleanupPending,
): Promise<ComputeVmRow | undefined> {
  const lease = computeWorkLeaseSql(3);
  const { rows } = await pool().query<ComputeVmRow>(
    `${lease.cte} UPDATE compute_vms
        SET metadata=jsonb_set(COALESCE(metadata, '{}'::jsonb),
                               '{stop_cleanup_pending}', $2::jsonb, true),
            public_ip=NULL, public_ssh_port=NULL,
            updated_at=NOW()
      WHERE id=$1${lease.clause}
      RETURNING *`,
    [id, pending, ...lease.values],
  );
  return requireFencedResourceUpdate(rows[0]);
}

/** What a stop still has to delete (markComputeVmStopCleanupPending). */
export interface ComputeVmStopCleanupPending {
  provider: string;
  region: string;
  boot_disk_name: string | null;
  boot_disk_provider_id: string | null;
  instance_generation: number | null;
  since: string;
}

/** The cleanup a stop left (markComputeVmStopCleanupPending), or undefined. */
export function stopCleanupPending(
  vm: Pick<ComputeVmRow, "metadata">,
): ComputeVmStopCleanupPending | undefined {
  return vm.metadata?.stop_cleanup_pending ?? undefined;
}

/** Forget the VM's recorded boot disk id (its stop deleted the disk), so
 * the next start creates a new disk instead of attaching a missing one;
 * the stop's pending cleanup is done with it. */
export async function clearComputeVmBootDiskId(
  id: string,
): Promise<ComputeVmRow | undefined> {
  const lease = computeWorkLeaseSql(2);
  const { rows } = await pool().query<ComputeVmRow>(
    `${lease.cte} UPDATE compute_vms
        SET metadata=(COALESCE(metadata, '{}'::jsonb) #- '{runtime,diskIds,boot}')
                       - 'stop_cleanup_pending',
            updated_at=NOW()
      WHERE id=$1${lease.clause}
      RETURNING *`,
    [id, ...lease.values],
  );
  return requireFencedResourceUpdate(rows[0]);
}

/** Forget the VM's pending cleanup of the location it moved from
 * (metadata.old_location_cleanup), if it is still this one. */
export async function clearComputeVmOldLocationCleanup(
  id: string,
  cleanup: Record<string, unknown>,
): Promise<ComputeVmRow | undefined> {
  const lease = computeWorkLeaseSql(3);
  const { rows } = await pool().query<ComputeVmRow>(
    `${lease.cte} UPDATE compute_vms
        SET metadata=CASE WHEN metadata->'old_location_cleanup' = $2::jsonb
                THEN metadata - 'old_location_cleanup'
                ELSE metadata
              END,
            updated_at=NOW()
      WHERE id=$1${lease.clause}
      RETURNING *`,
    [id, cleanup, ...lease.values],
  );
  return requireFencedResourceUpdate(rows[0]);
}

/** Record (or with null, clear) a VM's consecutive provision failures. */
export async function setComputeVmProvisionFailures(
  id: string,
  value: Record<string, unknown> | null,
): Promise<ComputeVmRow | undefined> {
  const lease = computeWorkLeaseSql(3);
  const { rows } = await pool().query<ComputeVmRow>(
    `${lease.cte} UPDATE compute_vms
        SET metadata=CASE WHEN $2::jsonb IS NULL
                THEN COALESCE(metadata, '{}'::jsonb) - 'provision_failures'
                ELSE jsonb_set(COALESCE(metadata, '{}'::jsonb),
                               '{provision_failures}', $2::jsonb, true)
              END,
            updated_at=NOW()
      WHERE id=$1${lease.clause}
      RETURNING *`,
    [id, value, ...lease.values],
  );
  return requireFencedResourceUpdate(rows[0]);
}

/** The /home disposition of a VM being deleted (cloud-home/deletion.ts):
 * decided once, under the VM's lock; never dropped by a write of the whole
 * metadata from a copy read earlier. */
const DISPOSITION_KEY = "cloud_home_on_delete";

/** The UPDATE for updateComputeVm (lease fenced), or undefined if nothing
 * is to be written. A metadata write keeps the row's /home disposition, and
 * desired_state 'deleted' is never changed (both may have been set by the
 * owner while the worker held an older copy of the row). */
function computeVmUpdateQuery(
  id: string,
  updates: Partial<ComputeVmRow>,
): { sql: string; values: unknown[] } | undefined {
  const allowed = new Set([
    "state",
    "desired_state",
    "effective_pricing_model",
    "funding_mode",
    "machine_type",
    // only for a stopped cloud /home VM moving to another region or provider
    "provider",
    "region",
    "zone",
    "boot_disk_id",
    "boot_disk_gb",
    "cpu",
    "ram_gb",
    "gpu_type",
    "gpu_count",
    "provider_spec",
    "os_license_hourly_price",
    "spot_hourly_price",
    "on_demand_hourly_price",
    "provider_instance_id",
    "instance_generation",
    "public_address_id",
    "public_address_state",
    "public_address_updated_at",
    "public_ip",
    "public_ssh_port",
    "dns_record_id",
    "dns_state",
    "dns_updated_at",
    "dns_error",
    "observed_bootstrap_revision",
    "ready_at",
    "stopped_at",
    "deleted_at",
    "error",
    "metadata",
    "spot_recovery_state",
    "expires_at",
    "billing_state",
    "billing_updated_at",
  ]);
  // the SSH port belongs to the address: clearing the address clears it
  if (
    Object.prototype.hasOwnProperty.call(updates, "public_ip") &&
    updates.public_ip == null &&
    !Object.prototype.hasOwnProperty.call(updates, "public_ssh_port")
  ) {
    updates = { ...updates, public_ssh_port: null };
  }
  const entries = Object.entries(updates).filter(([key]) => allowed.has(key));
  if (!entries.length) return undefined;
  const values = entries.map(([, value]) => value);
  const assignments = entries.map(([key], index) => {
    const p = `$${index + 2}`;
    if (key === "metadata") {
      // Server-owned keys: the deletion disposition, the explicit deletion
      // marker, and why CoCalc ended the VM. Written only by their own SQL
      // (recordVmDeletion, markComputeVmDeleteRequested, the expiry sweep;
      // cleared by clearComputeVmSystemEnd), never from a snapshot: the
      // incoming copy is dropped and the row's current value kept, so a
      // stale snapshot can neither lose nor resurrect one.
      return `metadata=(COALESCE(${p}::jsonb, '{}'::jsonb)
             - '${DISPOSITION_KEY}' - 'system_end' - 'delete_requested_by')
        || jsonb_strip_nulls(jsonb_build_object(
             '${DISPOSITION_KEY}', compute_vms.metadata->'${DISPOSITION_KEY}',
             'system_end', compute_vms.metadata->'system_end',
             'delete_requested_by', compute_vms.metadata->'delete_requested_by'))`;
    }
    if (key === "desired_state") {
      return `desired_state=CASE WHEN compute_vms.desired_state='deleted'
        THEN compute_vms.desired_state ELSE ${p} END`;
    }
    return `${key}=${p}`;
  });
  const lease = computeWorkLeaseSql(values.length + 2);
  return {
    sql: `${lease.cte} UPDATE compute_vms SET ${assignments.join(", ")}, updated_at=NOW()
     WHERE id=$1${lease.clause} RETURNING *`,
    values: [id, ...values, ...lease.values],
  };
}

export async function updateComputeVm(
  id: string,
  updates: Partial<ComputeVmRow>,
) {
  const query = computeVmUpdateQuery(id, updates);
  if (!query) return await getComputeVmById(id);
  const { rows } = await pool().query<ComputeVmRow>(query.sql, query.values);
  return requireFencedResourceUpdate(rows[0]);
}

/** updateComputeVm, but only if `holds` is true of the VM as it is now,
 * read under the lock that starts, stops and deletions take (the
 * scheduled-stop advisory lock and the row lock), held through the write:
 * nothing can change the VM's intent between the check and the write.
 * Returns the updated row, or `skipped` with the row as it was. */
export async function updateComputeVmIf(
  id: string,
  updates: Partial<ComputeVmRow>,
  holds: (current: ComputeVmRow) => boolean,
): Promise<
  { vm: ComputeVmRow; skipped?: false } | { vm?: ComputeVmRow; skipped: true }
> {
  const client = await pool().connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
      scheduledStopLockKey(id),
    ]);
    const { rows } = await client.query<ComputeVmRow>(
      "SELECT * FROM compute_vms WHERE id=$1 FOR UPDATE",
      [id],
    );
    const current = rows[0];
    if (!current || current.deleted_at || !holds(current)) {
      await client.query("COMMIT");
      return { vm: current, skipped: true };
    }
    const query = computeVmUpdateQuery(id, updates);
    let vm: ComputeVmRow | undefined = current;
    if (query) {
      const updated = await client.query<ComputeVmRow>(query.sql, query.values);
      vm = requireFencedResourceUpdate(updated.rows[0]);
    }
    await client.query("COMMIT");
    return { vm: vm! };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function addComputeVmSshPublicKey({
  id,
  owner_account_id,
  ssh_public_key,
}: {
  id: string;
  owner_account_id: string;
  ssh_public_key: string;
}): Promise<{ vm: ComputeVmRow; added: boolean }> {
  const client = await pool().connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query<ComputeVmRow>(
      "SELECT * FROM compute_vms " +
        "WHERE id=$1 AND owner_account_id=$2 AND deleted_at IS NULL " +
        "FOR UPDATE",
      [id, owner_account_id],
    );
    const vm = rows[0];
    if (!vm) {
      throw new Error("compute VM not found or access denied");
    }
    const sshPublicKeys = Array.from(
      new Set(
        [
          vm.ssh_public_key,
          ...(Array.isArray(vm.metadata?.ssh_public_keys)
            ? vm.metadata.ssh_public_keys
            : []),
        ]
          .map((value) => String(value ?? "").trim())
          .filter(Boolean),
      ),
    );
    if (sshPublicKeys.includes(ssh_public_key)) {
      await client.query("COMMIT");
      return { vm, added: false };
    }
    if (sshPublicKeys.length >= MAX_COMPUTE_VM_SSH_KEYS) {
      throw new Error(
        "compute VM SSH key limit reached (" + MAX_COMPUTE_VM_SSH_KEYS + ")",
      );
    }
    const metadataBytes =
      sshPublicKeys.reduce((total, key) => total + Buffer.byteLength(key), 0) +
      Buffer.byteLength(ssh_public_key);
    if (metadataBytes > MAX_COMPUTE_VM_SSH_KEY_METADATA_BYTES) {
      throw new Error("compute VM SSH public key metadata is too large");
    }
    sshPublicKeys.push(ssh_public_key);
    const metadata = { ...vm.metadata, ssh_public_keys: sshPublicKeys };
    const updated = await client.query<ComputeVmRow>(
      "UPDATE compute_vms " +
        "SET metadata=$2::jsonb, updated_at=NOW() " +
        "WHERE id=$1 RETURNING *",
      [id, JSON.stringify(metadata)],
    );
    await client.query("COMMIT");
    return { vm: updated.rows[0]!, added: true };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

export function computeVmSshPublicKeys(vm: ComputeVmRow): string[] {
  return Array.from(
    new Set(
      [
        vm.ssh_public_key,
        ...(Array.isArray(vm.metadata?.ssh_public_keys)
          ? vm.metadata.ssh_public_keys
          : []),
      ]
        .map((value) => String(value ?? "").trim())
        .filter(Boolean),
    ),
  );
}

export async function removeComputeVmSshPublicKey({
  id,
  owner_account_id,
  ssh_public_key,
}: {
  id: string;
  owner_account_id: string;
  ssh_public_key: string;
}): Promise<{ vm: ComputeVmRow; removed: boolean }> {
  const client = await pool().connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query<ComputeVmRow>(
      "SELECT * FROM compute_vms " +
        "WHERE id=$1 AND owner_account_id=$2 AND deleted_at IS NULL " +
        "FOR UPDATE",
      [id, owner_account_id],
    );
    const vm = rows[0];
    if (!vm) {
      throw new Error("compute VM not found or access denied");
    }
    const current = computeVmSshPublicKeys(vm);
    const remaining = current.filter((key) => key !== ssh_public_key);
    if (remaining.length === current.length) {
      await client.query("COMMIT");
      return { vm, removed: false };
    }
    const metadata = { ...vm.metadata, ssh_public_keys: remaining };
    const updated = await client.query<ComputeVmRow>(
      "UPDATE compute_vms " +
        "SET ssh_public_key=$2, metadata=$3::jsonb, updated_at=NOW() " +
        "WHERE id=$1 RETURNING *",
      [id, remaining[0] ?? "", JSON.stringify(metadata)],
    );
    await client.query("COMMIT");
    return { vm: updated.rows[0]!, removed: true };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

export async function insertComputeInstance(
  vm: ComputeVmRow,
  db: Pick<ReturnType<typeof pool>, "query"> = pool(),
) {
  await db.query(
    `INSERT INTO compute_vm_instances (
       id, vm_id, owner_account_id, owning_bay_id, project_id, generation,
       provider_instance_id, machine_type, pricing_model, public_ip,
       public_address_id, hourly_price, created_at
     )
     SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,NOW()
     WHERE NOT EXISTS (
       SELECT 1 FROM compute_vm_instances WHERE vm_id=$2 AND generation=$6
     )`,
    [
      randomUUID(),
      vm.id,
      vm.owner_account_id,
      vm.owning_bay_id,
      vm.project_id,
      vm.instance_generation,
      vm.provider_instance_id,
      vm.machine_type,
      vm.effective_pricing_model,
      vm.public_ip ?? null,
      vm.public_address_id ?? null,
      vm.effective_pricing_model === "spot"
        ? vm.spot_hourly_price
        : vm.on_demand_hourly_price,
    ],
  );
}

/** The VM's current instance generation already ended (its instance was
 * stopped or deleted): a new start must begin a new generation rather than
 * reuse that row (its times would be the old instance's). */
export async function computeInstanceGenerationEnded(
  vm: Pick<ComputeVmRow, "id" | "instance_generation">,
): Promise<boolean> {
  const { rows } = await pool().query(
    `SELECT 1 FROM compute_vm_instances
      WHERE vm_id=$1 AND generation=$2
        AND (stopped_at IS NOT NULL OR deleted_at IS NOT NULL)`,
    [vm.id, vm.instance_generation],
  );
  return rows.length > 0;
}

export async function listCurrentComputeInstanceTimings(vmIds: string[]) {
  if (!vmIds.length) return [];
  const { rows } = await pool().query<ComputeVmInstanceTimingRow>(
    `SELECT instance.vm_id, instance.generation, instance.created_at,
            instance.running_at, instance.ready_at
       FROM compute_vm_instances instance
       JOIN compute_vms vm
         ON vm.id=instance.vm_id
        AND vm.instance_generation=instance.generation
      WHERE vm.id=ANY($1::uuid[])`,
    [vmIds],
  );
  return rows;
}

export async function updateComputeInstance(
  vm: ComputeVmRow,
  updates: {
    provider_instance_id?: string;
    public_ip?: string | null;
    running?: boolean;
    ready?: boolean;
    preempted?: boolean;
    stopped?: boolean;
    deleted?: boolean;
    terminal_reason?: string;
  },
) {
  const sets: string[] = [];
  const values: any[] = [vm.id, vm.instance_generation];
  const addValue = (sql: string, value: any) => {
    values.push(value);
    sets.push(`${sql}=$${values.length}`);
  };
  if (updates.provider_instance_id !== undefined) {
    addValue("provider_instance_id", updates.provider_instance_id);
  }
  if (updates.public_ip !== undefined) {
    addValue("public_ip", updates.public_ip);
  }
  if (updates.running) sets.push("running_at=COALESCE(running_at,NOW())");
  if (updates.ready) sets.push("ready_at=COALESCE(ready_at,NOW())");
  if (updates.preempted) {
    sets.push("preempted_at=COALESCE(preempted_at,NOW())");
  }
  if (updates.stopped) sets.push("stopped_at=COALESCE(stopped_at,NOW())");
  if (updates.deleted) sets.push("deleted_at=COALESCE(deleted_at,NOW())");
  if (updates.terminal_reason !== undefined) {
    addValue("terminal_reason", updates.terminal_reason);
  }
  if (!sets.length) return;
  await pool().query(
    `UPDATE compute_vm_instances SET ${sets.join(", ")}
     WHERE vm_id=$1 AND generation=$2`,
    values,
  );
}

export async function appendComputeEvent(opts: {
  vm: ComputeVmRow;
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
     ) VALUES ($1,'vm',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,NOW())`,
    [
      randomUUID(),
      opts.vm.id,
      opts.vm.owner_account_id,
      opts.vm.project_id,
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

export async function enqueueComputeWork(opts: {
  resource_kind?: "vm" | "volume";
  resource_id: string;
  action: string;
  idempotency_key: string;
  payload?: Record<string, any>;
  not_before?: Date;
  /** "queued": skip only if the same action is already queued, so work
   * requested while one runs runs after it (e.g. "Save /home now" during a
   * periodic save that read /home before the request) */
  dedupe?: "queued" | "active";
  /** in this client's open transaction (e.g. with the record it serves) */
  db?: { query: (sql: string, params?: any[]) => Promise<any> };
}) {
  const id = randomUUID();
  const states =
    opts.dedupe === "queued" ? ["queued"] : ["queued", "in_progress"];
  const { rowCount } = await (opts.db ?? pool()).query(
    `INSERT INTO compute_resource_work (
       id, resource_kind, resource_id, action, idempotency_key, payload,
       state, attempt, not_before, created_at, updated_at
     )
     SELECT $1,$7,$2,$3,$4,$5,'queued',0,$6,NOW(),NOW()
     WHERE NOT EXISTS (
       SELECT 1 FROM compute_resource_work
       WHERE resource_id=$2 AND action=$3 AND state = ANY($8::text[])
     )`,
    [
      id,
      opts.resource_id,
      opts.action,
      opts.idempotency_key,
      opts.payload ?? {},
      opts.not_before ?? null,
      opts.resource_kind ?? "vm",
      states,
    ],
  );
  return rowCount ? id : undefined;
}

export async function claimComputeWork(opts: {
  worker_id: string;
  limit: number;
}) {
  const client = await pool().connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `UPDATE compute_resource_work
       SET state='queued', locked_by=NULL, locked_at=NULL,
           attempt=attempt+1, updated_at=NOW(), error='requeued stale work'
       WHERE state='in_progress' AND locked_at < NOW() - interval '10 minutes'`,
    );
    const { rows } = await client.query<ComputeWorkRow>(
      `SELECT work.* FROM compute_resource_work AS work
       WHERE work.state='queued'
         AND (work.not_before IS NULL OR work.not_before <= NOW())
         AND NOT EXISTS (
           SELECT 1 FROM compute_resource_work AS active
           WHERE active.resource_id=work.resource_id
             AND active.state='in_progress'
         )
         AND NOT EXISTS (
           SELECT 1 FROM compute_resource_work AS earlier
           WHERE earlier.resource_id=work.resource_id
             AND earlier.state='queued'
             AND (earlier.not_before IS NULL OR earlier.not_before <= NOW())
             AND earlier.queue_order < work.queue_order
         )
       ORDER BY work.queue_order
       LIMIT $1 FOR UPDATE OF work SKIP LOCKED`,
      [opts.limit],
    );
    if (rows.length) {
      await client.query(
        `UPDATE compute_resource_work
         SET state='in_progress', locked_by=$1, locked_at=NOW(), updated_at=NOW()
         WHERE id=ANY($2::uuid[])`,
        [opts.worker_id, rows.map(({ id }) => id)],
      );
    }
    await client.query("COMMIT");
    return rows;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

/** The same work row queued again, carrying `payload`, in one statement
 * fenced by this attempt's lease: no separate insert that could fail or be
 * dropped as a duplicate. False when the lease no longer holds it. (It
 * writes the payload this attempt read: a sighting upserted into the row
 * while it ran is replaced by the one it carried. The row still carries a
 * sighting, so a settlement stays refused; only which sighting it holds may
 * be the earlier one.) */
export async function requeueComputeWorkWithPayload(opts: {
  id: string;
  worker_id: string;
  attempt: number;
  payload: Record<string, any>;
  not_before: Date;
  error?: string;
}): Promise<boolean> {
  const result = await pool().query(
    `UPDATE compute_resource_work
     SET state='queued', payload=$2, not_before=$3, error=$4,
         locked_by=NULL, locked_at=NULL, attempt=attempt+1, updated_at=NOW()
     WHERE id=$1 AND state='in_progress' AND locked_by=$5 AND attempt=$6`,
    [
      opts.id,
      opts.payload,
      opts.not_before,
      opts.error?.slice(0, 4000) ?? null,
      opts.worker_id,
      opts.attempt,
    ],
  );
  return result.rowCount === 1;
}

/** The action of work that only records a provider's sighting of a volume
 * (carried in its payload; recorded first, as for any volume work). */
export const RECORD_PROVIDER_SIGHTING_ACTION = "record_provider_sighting";

/** The volume's one sighting carrier: a work row (action
 * RECORD_PROVIDER_SIGHTING_ACTION, unique per volume) carrying the latest
 * sighting that couldn't be recorded. Written whatever other work exists
 * (never dropped as a duplicate of it, never merged into it); queued again
 * if it had already run. A settlement refuses while any work row carries a
 * sighting. True if the row was written. */
export async function upsertProviderSightingWork(
  volume_id: string,
  payload: Record<string, any>,
): Promise<boolean> {
  const id = randomUUID();
  const result = await pool().query(
    `INSERT INTO compute_resource_work (
       id, resource_kind, resource_id, action, idempotency_key, payload,
       state, attempt, created_at, updated_at
     ) VALUES ($1,'volume',$2,$3,$4,$5,'queued',0,NOW(),NOW())
     ON CONFLICT (resource_id) WHERE action='${RECORD_PROVIDER_SIGHTING_ACTION}'
     DO UPDATE SET
       payload=compute_resource_work.payload || EXCLUDED.payload,
       state=CASE WHEN compute_resource_work.state IN ('done','failed')
                  THEN 'queued' ELSE compute_resource_work.state END,
       not_before=NULL, updated_at=NOW()`,
    [
      id,
      volume_id,
      RECORD_PROVIDER_SIGHTING_ACTION,
      `sighting:${volume_id}`,
      payload,
    ],
  );
  return (result.rowCount ?? 0) > 0;
}

export async function finishComputeWork(opts: {
  id: string;
  worker_id: string;
  attempt: number;
  state: "done" | "failed";
  error?: string;
}) {
  const result = await pool().query(
    `UPDATE compute_resource_work
     SET state=$2, error=$3, locked_by=NULL, locked_at=NULL, updated_at=NOW()
     WHERE id=$1 AND state='in_progress' AND locked_by=$4 AND attempt=$5`,
    [
      opts.id,
      opts.state,
      opts.error?.slice(0, 4000) ?? null,
      opts.worker_id,
      opts.attempt,
    ],
  );
  return result.rowCount === 1;
}

export async function heartbeatComputeWork(opts: {
  id: string;
  worker_id: string;
  attempt: number;
}) {
  const result = await pool().query(
    `UPDATE compute_resource_work
     SET locked_at=NOW(), updated_at=NOW()
     WHERE id=$1 AND state='in_progress' AND locked_by=$2 AND attempt=$3`,
    [opts.id, opts.worker_id, opts.attempt],
  );
  return result.rowCount === 1;
}

export async function renewCurrentComputeWorkLease(): Promise<void> {
  const lease = currentComputeWorkLease();
  if (!lease) return;
  if (
    lease.lost ||
    !(await heartbeatComputeWork({
      id: lease.id,
      worker_id: lease.worker_id,
      attempt: lease.attempt,
    }))
  ) {
    markCurrentComputeWorkLeaseLost();
    throw new ComputeWorkLeaseLostError();
  }
}

/** A VM whose deletion deadline (lease, expires_at) passed is STOPPED with
 * the ordinary stop (a cloud drive's final save first), never deleted
 * (William, Dec 18 2026: stop first, never delete first; Phase 1 deletes
 * nothing automatically). It stays stopped, its disk or drive kept and
 * billed, until its owner extends or clears the deadline and starts it, or
 * deletes it.
 *
 * Durable: the stop intent, the reason (metadata.system_end, kept across
 * metadata writes, see updateComputeVm) and a dedicated "stop" work item
 * are written in ONE statement, so neither a crash nor an ordinary
 * reconcile already in flight can lose the stop. A VM whose expiry stop
 * hasn't finished (not stopped, and no stop work queued or running) gets a
 * new stop work item on a later sweep (at most every 15 minutes, at most
 * LEASE_EXPIRED_STOP_RETRY_LIMIT times; then listExpiredStopsGivenUp
 * reports it to the admins); only the first one is a notice. */
export async function enqueueExpiredComputeVms(limit = 100, vm_id?: string) {
  const { rows } = await pool().query<{ id: string }>(
    `WITH due AS (
       SELECT id FROM compute_vms c
        WHERE deleted_at IS NULL AND expires_at IS NOT NULL
          AND expires_at <= NOW() AND desired_state <> 'deleted'
          AND ($2::uuid IS NULL OR id=$2::uuid)
          AND ${COMPUTE_VM_V2_SQL}
          AND (desired_state='running'
               OR (metadata#>>'{system_end,reason}'='lease_expired'
                   AND state <> 'stopped'
                   AND COALESCE((metadata#>>'{system_end,retries}')::int, 0)
                       < ${LEASE_EXPIRED_STOP_RETRY_LIMIT}
                   -- backoff on the VM row itself: a concurrent sweep that
                   -- locks the row after this one committed re-checks this
                   -- on the new row version (its snapshot of the work
                   -- table below may be older)
                   AND COALESCE((metadata#>>'{system_end,queued_at}')::timestamptz,
                                '-infinity') < NOW() - interval '15 minutes'
                   AND NOT EXISTS (
                     SELECT 1 FROM compute_resource_work w
                      WHERE w.resource_id=c.id AND w.action='stop'
                        AND (w.state IN ('queued','in_progress')
                             -- (backoff: a stop that finished recently,
                             --  e.g. one waiting on a blocked final save)
                             OR w.updated_at > NOW() - interval '15 minutes'))))
        -- first stops before retries: blocked retries never hold up a
        -- VM that is still meant to run
        ORDER BY (desired_state='running') DESC, expires_at
        LIMIT $1 FOR UPDATE SKIP LOCKED),
     marked AS (
       UPDATE compute_vms v
          SET desired_state='stopped', updated_at=NOW(), error='lease expired',
              metadata=jsonb_set(COALESCE(v.metadata,'{}'::jsonb), '{system_end}',
                CASE WHEN v.desired_state='running'
                  -- a new expiry (a first stop): nothing carried over from
                  -- an earlier one
                  THEN jsonb_build_object(
                    'reason', 'lease_expired',
                    'expires_at', v.expires_at,
                    'at', to_jsonb(NOW()),
                    'retry', false,
                    'queued_at', to_jsonb(NOW()),
                    'retries', 0)
                  ELSE jsonb_build_object(
                    'reason', 'lease_expired',
                    'expires_at', v.expires_at,
                    'at', COALESCE(v.metadata#>'{system_end,at}', to_jsonb(NOW())),
                    'retry', true,
                    'queued_at', to_jsonb(NOW()),
                    'retries', COALESCE((v.metadata#>>'{system_end,retries}')::int, 0) + 1)
                END)
         FROM due WHERE v.id=due.id
       RETURNING v.id, v.expires_at, v.stop_generation, v.instance_generation,
                 (v.metadata#>>'{system_end,retry}')::boolean AS retry,
                 (v.metadata#>>'{system_end,retries}')::int AS retries)
     INSERT INTO compute_resource_work (
       id, resource_kind, resource_id, action, idempotency_key, payload,
       state, attempt, not_before, created_at, updated_at)
     SELECT gen_random_uuid(), 'vm', m.id, 'stop',
            CASE WHEN m.retry
              THEN '${LEASE_EXPIRED_STOP_RETRY_KEY}' || m.id || ':' || to_char(m.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') || ':' || m.retries
              ELSE '${LEASE_EXPIRED_STOP_KEY}' || m.id || ':' || to_char(m.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
            END,
            jsonb_build_object('stop_generation', m.stop_generation,
                               'instance_generation', m.instance_generation,
                               'reason', 'lease_expired'),
            'queued', 0, NULL, NOW(), NOW()
       FROM marked m
     -- one active expiry stop per VM (the unique index
     -- compute_resource_work_one_active_expiry_stop)
     ON CONFLICT DO NOTHING
     RETURNING resource_id AS id`,
    [limit, vm_id ?? null],
  );
  return rows.length;
}

/** Stops retried for one expiry before giving up (with the 15-minute
 * backoff: about two hours). */
export const LEASE_EXPIRED_STOP_RETRY_LIMIT = 8;

/** Expired VMs whose stop was retried LEASE_EXPIRED_STOP_RETRY_LIMIT times
 * and still isn't done (not stopped, no stop work queued or running), not
 * yet reported: the worker alerts, then marks each with
 * markExpiredStopGivenUp (so a failed alert is retried on the next pass). */
export async function listExpiredStopsGivenUp(): Promise<
  {
    id: string;
    name: string;
    owner_account_id: string;
    state: string;
    instance_generation: number;
    expiry_at: string;
    /** a course VM's payer (its instructor), told too */
    course_payer: string | null;
  }[]
> {
  const { rows } = await pool().query(
    `SELECT id, name, owner_account_id, state, instance_generation,
            metadata#>>'{system_end,at}' AS expiry_at,
            -- (a COURSE binding: personal funding uses the same slot)
            CASE WHEN metadata#>>'{billing,course_funding,binding,source,kind}'='course'
              THEN metadata#>>'{billing,course_funding,binding,payer_account_id}'
            END AS course_payer
       FROM compute_vms c
      WHERE deleted_at IS NULL AND desired_state <> 'deleted'
        -- (still expired: an extension or a start clears system_end, but
        --  check the deadline itself too)
        AND expires_at IS NOT NULL AND expires_at <= NOW()
        AND metadata#>>'{system_end,reason}'='lease_expired'
        AND state <> 'stopped'
        AND COALESCE((metadata#>>'{system_end,retries}')::int, 0)
            >= ${LEASE_EXPIRED_STOP_RETRY_LIMIT}
        AND NOT (metadata->'system_end' ? 'gave_up_at')
        AND NOT EXISTS (
          SELECT 1 FROM compute_resource_work w
           WHERE w.resource_id=c.id AND w.action='stop'
             AND w.state IN ('queued','in_progress'))
      LIMIT 100`,
  );
  return rows;
}

/** Record that the give-up of THIS expiry (`expiry_at`, its
 * system_end.at as listed) was reported (system_end.gave_up_at); false if
 * the VM's expiry changed meanwhile (cleared, or a new expiry with its own
 * retries), so a late acknowledgment never marks a fresh one. */
export async function markExpiredStopGivenUp(
  id: string,
  expiry_at: string,
): Promise<boolean> {
  const { rowCount } = await pool().query(
    `UPDATE compute_vms
        SET metadata=jsonb_set(metadata, '{system_end,gave_up_at}', to_jsonb(NOW())),
            updated_at=NOW()
      WHERE id=$1 AND metadata#>>'{system_end,reason}'='lease_expired'
        AND metadata#>>'{system_end,at}' = $2
        AND COALESCE((metadata#>>'{system_end,retries}')::int, 0)
            >= ${LEASE_EXPIRED_STOP_RETRY_LIMIT}
        AND expires_at IS NOT NULL AND expires_at <= NOW()
        AND NOT (metadata->'system_end' ? 'gave_up_at')`,
    [id, expiry_at],
  );
  return !!rowCount;
}

/** The work key prefixes of deletions the system queued before stop-first
 * (an expired lease, unpaid funding, the end of course funding). */
export const LEGACY_SYSTEM_DELETE_KEYS = [
  "expire:",
  "billing-delete:",
  "course-delete:",
];

export function isLegacySystemDeleteKey(key?: string | null): boolean {
  return !!key && LEGACY_SYSTEM_DELETE_KEYS.some((p) => key.startsWith(p));
}

/** The work key prefixes of volume deletions the system queued before
 * stop-first (unfunded, course storage ended). */
export const LEGACY_SYSTEM_VOLUME_DELETE_KEYS = [
  "billing-delete-volume:",
  "course-volume-delete:",
];

const likeAny = (col: string, prefixes: string[]) =>
  `(${prefixes.map((p) => `${col} LIKE '${p}%'`).join(" OR ")})`;

/** Whether VM `v` is a deletion the system decided before stop-first
 * (SQL over compute_vms v, meant to be deleted, not yet deleted):
 *
 * - a SYSTEM deletion: a legacy system delete key on the VM's work (any
 *   state), or what those paths wrote: error 'lease expired' (expiry) or
 *   billing enforcement 'deprovision_pending' (unpaid);
 * - never an EXPLICIT one: every explicit deletion (the owner's deleteVm,
 *   account deletion, the cloud drive choice) records a 'delete' event
 *   and, since stop-first, a marker (delete_requested_by or
 *   cloud_home_on_delete) that metadata writes keep. */
const LEGACY_SYSTEM_VM_DELETION_SQL = `(
  v.desired_state='deleted' AND v.deleted_at IS NULL
  AND NOT (COALESCE(v.metadata,'{}'::jsonb) ? '${DISPOSITION_KEY}')
  AND NOT (COALESCE(v.metadata,'{}'::jsonb) ? 'delete_requested_by')
  AND NOT EXISTS (
    SELECT 1 FROM compute_resource_events e
     WHERE e.resource_kind='vm' AND e.resource_id=v.id AND e.action='delete')
  AND (v.error='lease expired'
       OR v.metadata#>>'{billing,enforcement,state}'='deprovision_pending'
       OR EXISTS (
         SELECT 1 FROM compute_resource_work w
          WHERE w.resource_id=v.id AND w.action='delete'
            AND ${likeAny("w.idempotency_key", LEGACY_SYSTEM_DELETE_KEYS)})))`;

/** The revert: a stop intent, and the reason (metadata.system_end,
 * legacy). (SET clause over compute_vms v.) */
const REVERT_VM_DELETION_SET = `desired_state='stopped',
  state=CASE WHEN v.state='deleting' THEN 'stopping' ELSE v.state END,
  metadata=jsonb_set(COALESCE(v.metadata,'{}'::jsonb), '{system_end}',
    jsonb_build_object(
      'reason', CASE
        WHEN v.metadata#>>'{billing,enforcement,state}'='deprovision_pending'
          THEN 'billing_unpaid'
        WHEN v.metadata#>'{billing,course_funding}' IS NOT NULL
             AND v.error IS DISTINCT FROM 'lease expired'
          THEN 'course_funding_ended'
        ELSE 'lease_expired' END,
      'expires_at', v.expires_at,
      'at', to_jsonb(NOW()),
      'legacy', true)),
  updated_at=NOW()`;

/** The same for volumes (compute_volumes v): a legacy key on its work, or
 * unfunded or past its course storage; never one with the explicit
 * deletion marker (set in the same statement as the intent since
 * stop-first) or a 'delete' event (from before). */
const LEGACY_SYSTEM_VOLUME_DELETION_SQL = `(
  v.desired_state='deleted' AND v.deleted_at IS NULL
  AND NOT (COALESCE(v.metadata,'{}'::jsonb) ? 'delete_requested_by')
  AND NOT EXISTS (
    SELECT 1 FROM compute_resource_events e
     WHERE e.resource_kind='volume' AND e.resource_id=v.id AND e.action='delete')
  AND (v.metadata#>>'{billing,enforcement,state}'='unfunded'
       OR v.metadata#>>'{billing,course_funding,service_ended_at}' IS NOT NULL
       OR EXISTS (
         SELECT 1 FROM compute_resource_work w
          WHERE w.resource_id=v.id AND w.action='delete_volume'
            AND ${likeAny("w.idempotency_key", LEGACY_SYSTEM_VOLUME_DELETE_KEYS)})))`;

const REVERT_VOLUME_DELETION_SET = `desired_state='ready',
  state=CASE WHEN v.state='deleting' THEN 'ready' ELSE v.state END,
  updated_at=NOW()`;

/** Deletions the system decided before stop-first become stops (the VM is
 * kept: stop first, never delete first): a batch, skipping rows another
 * transaction holds (the worker's pass before claiming work; the one place
 * a VM is removed decides for itself with decideVmDeletion). Returns the
 * reverted VMs. */
export async function revertLegacySystemDeletions(
  opts: { limit?: number } = {},
): Promise<string[]> {
  const { rows } = await pool().query<{ id: string }>(
    `WITH due AS (
       SELECT id FROM compute_vms v
        WHERE ${LEGACY_SYSTEM_VM_DELETION_SQL}
        LIMIT $1 FOR UPDATE SKIP LOCKED)
     UPDATE compute_vms v SET ${REVERT_VM_DELETION_SET}
       FROM due WHERE v.id=due.id
     RETURNING v.id`,
    [opts.limit ?? 100],
  );
  return rows.map((r) => r.id);
}

/** The same batch for volumes: each becomes ready again (kept). */
export async function revertLegacySystemVolumeDeletions(
  opts: { limit?: number } = {},
): Promise<string[]> {
  const { rows } = await pool().query<{ id: string }>(
    `WITH due AS (
       SELECT id FROM compute_volumes v
        WHERE ${LEGACY_SYSTEM_VOLUME_DELETION_SQL}
        LIMIT $1 FOR UPDATE SKIP LOCKED)
     UPDATE compute_volumes v SET ${REVERT_VOLUME_DELETION_SET}
       FROM due WHERE v.id=due.id
     RETURNING v.id`,
    [opts.limit ?? 100],
  );
  return rows.map((r) => r.id);
}

/** What removing a resource may do, decided under its row lock:
 * - "delete": it is meant to be deleted, by an explicit deletion (or one
 *   with no sign of the system): `row` is the current row, to delete;
 * - "keep": it isn't meant to be deleted (anymore), or it was a deletion
 *   the system decided before stop-first, reverted now. */
export type DeletionDecision<Row> =
  | { decision: "delete"; row: Row }
  | { decision: "keep"; reverted: boolean };

async function decideDeletion<Row>(
  table: "compute_vms" | "compute_volumes",
  legacySql: string,
  revertSet: string,
  id: string,
): Promise<DeletionDecision<Row>> {
  const client = await pool().connect();
  try {
    await client.query("BEGIN");
    // a BLOCKING row lock (never SKIP LOCKED): whatever holds the row
    // (a batch revert, an owner's request) finishes first, and this
    // decides on the row as it is then
    const { rows } = await client.query(
      `SELECT v.*, ${legacySql} AS legacy_system_deletion
         FROM ${table} v WHERE v.id=$1 FOR UPDATE`,
      [id],
    );
    const row = rows[0];
    let result: DeletionDecision<Row>;
    if (!row || (row.desired_state !== "deleted" && !row.deleted_at)) {
      result = { decision: "keep", reverted: false };
    } else if (row.legacy_system_deletion) {
      await client.query(`UPDATE ${table} v SET ${revertSet} WHERE v.id=$1`, [
        id,
      ]);
      result = { decision: "keep", reverted: true };
    } else {
      const { legacy_system_deletion: _, ...current } = row;
      result = { decision: "delete", row: current as Row };
    }
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** Decide, under the VM's row lock, whether removing it may go on (see
 * DeletionDecision); a deletion the system decided before stop-first is
 * reverted to a stop here. */
export async function decideVmDeletion(
  id: string,
): Promise<DeletionDecision<ComputeVmRow>> {
  return await decideDeletion<ComputeVmRow>(
    "compute_vms",
    LEGACY_SYSTEM_VM_DELETION_SQL,
    REVERT_VM_DELETION_SET,
    id,
  );
}

/** The same for a volume (compute_volumes). */
export async function decideVolumeDeletion(
  id: string,
): Promise<DeletionDecision<ComputeVolumeRow>> {
  return await decideDeletion<ComputeVolumeRow>(
    "compute_volumes",
    LEGACY_SYSTEM_VOLUME_DELETION_SQL,
    REVERT_VOLUME_DELETION_SET,
    id,
  );
}

/** An explicit deletion (the owner's or an agent's deleteVm, of a VM
 * without a cloud drive): the intent and its marker in one statement on the
 * current row (never a metadata snapshot). The first marker stays. */
export async function markComputeVmDeleteRequested(
  id: string,
  requested_by: string,
): Promise<ComputeVmRow | undefined> {
  const { rows } = await pool().query<ComputeVmRow>(
    `UPDATE compute_vms
        SET desired_state='deleted', state='deleting',
            metadata=jsonb_set(COALESCE(metadata,'{}'::jsonb), '{delete_requested_by}',
              COALESCE(metadata->'delete_requested_by', to_jsonb($2::text))),
            updated_at=NOW()
      WHERE id=$1 AND deleted_at IS NULL
      RETURNING *`,
    [id, requested_by],
  );
  return rows[0];
}

/** Set the VM's deletion deadline (expires_at). A deadline in the future,
 * or none, also clears the "lease expired" error and forgets why CoCalc
 * ended the VM (metadata.system_end), in the same statement, so a clear
 * can never land after a newer expiry wrote its own reason. */
export async function setComputeVmExpiresAt(
  id: string,
  expires_at: Date | null,
): Promise<ComputeVmRow | undefined> {
  const { rows } = await pool().query<ComputeVmRow>(
    `UPDATE compute_vms
        SET expires_at=$2::timestamptz,
            error=CASE WHEN ($2::timestamptz IS NULL OR $2::timestamptz > NOW())
                            AND error='lease expired' THEN NULL ELSE error END,
            metadata=CASE WHEN $2::timestamptz IS NULL OR $2::timestamptz > NOW()
                          THEN COALESCE(metadata,'{}'::jsonb) - 'system_end'
                          ELSE metadata END,
            updated_at=NOW()
      WHERE id=$1 AND deleted_at IS NULL
      RETURNING *`,
    [id, expires_at],
  );
  return rows[0];
}

/** Forget why CoCalc ended the VM (metadata.system_end): its owner
 * extended or cleared the deadline, or started it again. */
export async function clearComputeVmSystemEnd(id: string): Promise<void> {
  await pool().query(
    `UPDATE compute_vms SET metadata=metadata - 'system_end', updated_at=NOW()
      WHERE id=$1 AND metadata ? 'system_end'`,
    [id],
  );
}

/** The work key prefix of the stop for an expired deletion deadline (the
 * owner is notified of this one). */
export const LEASE_EXPIRED_STOP_KEY = "lease-expired-stop:";
/** A later stop for the same expiry, when the first didn't finish (no new
 * notice). */
export const LEASE_EXPIRED_STOP_RETRY_KEY = "lease-expired-stop-retry:";
/** The work key prefix of a stop for unpaid personal funding. */
export const BILLING_STOP_KEY = "billing-stop:";

export async function enqueueComputeEmergencyStops(limit = 100) {
  const { rows } = await pool().query<{ id: string }>(
    `UPDATE compute_vms
     SET desired_state='stopped', updated_at=NOW(),
         error='site-wide emergency stop requested'
     WHERE id IN (
       SELECT id FROM compute_vms
       WHERE deleted_at IS NULL AND desired_state='running'
         AND ${COMPUTE_VM_V2_SQL}
       ORDER BY updated_at ASC LIMIT $1 FOR UPDATE SKIP LOCKED
     )
     RETURNING id`,
    [limit],
  );
  for (const { id } of rows) {
    await enqueueComputeWork({
      resource_id: id,
      action: "reconcile",
      idempotency_key: `emergency-stop:${id}:${Date.now()}`,
    });
  }
  return rows.length;
}

export async function enqueueComputeReconciliation(limit = 100) {
  const { rows } = await pool().query<{ id: string }>(
    `SELECT id FROM compute_vms
     WHERE deleted_at IS NULL AND (expires_at IS NULL OR expires_at > NOW())
       AND ${COMPUTE_VM_V2_SQL}
       -- An intentional stop on a provider whose stop does not keep the
       -- instance (e.g. Nebius) deletes it while retaining its disks.
       -- Provider inventory still detects an unexpected live instance.
       AND NOT (provider = ANY($2::text[]) AND desired_state='stopped' AND state='stopped')
     ORDER BY updated_at ASC LIMIT $1`,
    [
      limit,
      managedComputeProviderIdsWhere(
        ({ stopKeepsInstance }) => !stopKeepsInstance,
      ),
    ],
  );
  for (const { id } of rows) {
    await enqueueComputeWork({
      resource_id: id,
      action: "reconcile",
      idempotency_key: `reconcile:${id}`,
    });
  }
  return rows.length;
}
