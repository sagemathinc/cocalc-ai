/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { randomBytes, randomUUID } from "node:crypto";
import getPool, { type PoolClient } from "@cocalc/database/pool";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import { managedComputeProviderIdsWhere } from "@cocalc/util/compute-vm-providers";
import {
  COMPUTE_VM_V2_SQL,
  DELETE_IS_DUE_SQL,
  UNCONFIRMED_STOP,
} from "./contract";
import { computeVmDnsLabelPrefix } from "./resource-names";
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
    /** for a VM with a cloud /home */
    max_cloud_homes?: number;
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
      if (limits.max_cloud_homes !== undefined) {
        // (those that were deleted count, too)
        const max_new = 2 * limits.max_cloud_homes;
        const { rows: today } = await client.query<{ count: number }>(
          `SELECT COUNT(*)::int AS count FROM compute_vms
            WHERE owner_account_id=$1 AND metadata->'cloud_home' = 'true'
              AND created_at > NOW() - INTERVAL '1 day'`,
          [row.owner_account_id],
        );
        if (today[0].count >= max_new) {
          throw new Error(
            `you have made ${today[0].count} VMs with a cloud drive in the last 24 hours, and your membership allows ${max_new}. Please try again later, or choose a persistent disk`,
          );
        }
        // (also those whose first start hasn't made theirs yet)
        const { rows: homes } = await client.query<{ count: number }>(
          `SELECT ((SELECT COUNT(*) FROM compute_cloud_volumes
                     WHERE owner_account_id=$1 AND state <> 'deleting')
                 + (SELECT COUNT(*) FROM compute_vms vm
                     WHERE vm.owner_account_id=$1 AND vm.deleted_at IS NULL
                       AND vm.desired_state <> 'deleted'
                       AND vm.metadata->'cloud_home' = 'true'
                       AND NOT EXISTS (SELECT 1 FROM compute_cloud_volumes v
                                        WHERE v.vm_id=vm.id)))::int AS count`,
          [row.owner_account_id],
        );
        if (homes[0].count >= limits.max_cloud_homes) {
          throw new Error(
            `your membership allows ${limits.max_cloud_homes} cloud drives, and you have ${homes[0].count}. Delete a VM that you don't need any more, or choose a persistent disk`,
          );
        }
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
    `SELECT vm.*, (
         SELECT access.state FROM compute_vm_project_access access
          WHERE access.vm_id=vm.id AND access.project_id=$1
            AND access.revoked_at IS NULL
       ) AS project_access_state
     FROM compute_vms vm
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

// (in the order in which the provider was asked, by checked_at: a late answer
// never replaces a newer one)
export async function updateComputeVmProviderObservation(
  id: string,
  observation: Record<string, unknown>,
): Promise<ComputeVmRow | undefined> {
  const lease = computeWorkLeaseSql(3);
  const { rows } = await pool().query<ComputeVmRow>(
    `${lease.cte} UPDATE compute_vms
        SET metadata=CASE
              WHEN ($2::jsonb->>'checked_at') COLLATE "C" <
                   (metadata#>>'{provider_observation,checked_at}') COLLATE "C"
              THEN metadata
              ELSE jsonb_set(
                COALESCE(metadata, '{}'::jsonb),
                '{provider_observation}',
                COALESCE(metadata->'provider_observation', '{}'::jsonb) || $2::jsonb,
                true
              ) END,
            updated_at=NOW()
      WHERE id=$1${lease.clause}
      RETURNING *`,
    [id, observation, ...lease.values],
  );
  return requireFencedResourceUpdate(rows[0]);
}

const UPDATABLE_COMPUTE_VM_COLUMNS = new Set([
  "state",
  "desired_state",
  "desired_pricing_model",
  "effective_pricing_model",
  "funding_mode",
  "machine_type",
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

/** updateComputeVm in the transaction of `db`. */
export async function updateComputeVmWith(
  db: Pick<ReturnType<typeof pool>, "query">,
  id: string,
  updates: Partial<ComputeVmRow>,
): Promise<ComputeVmRow | undefined> {
  const entries = Object.entries(updates).filter(([key]) =>
    UPDATABLE_COMPUTE_VM_COLUMNS.has(key),
  );
  const values = entries.map(([, value]) => value);
  const assignments = entries.map(([key], index) => `${key}=$${index + 2}`);
  const lease = computeWorkLeaseSql(values.length + 2);
  const { rows } = await db.query<ComputeVmRow>(
    `${lease.cte} UPDATE compute_vms SET ${[...assignments, "updated_at=NOW()"].join(", ")}
     WHERE id=$1${lease.clause} RETURNING *`,
    [id, ...values, ...lease.values],
  );
  return requireFencedResourceUpdate(rows[0]);
}

export async function updateComputeVm(
  id: string,
  updates: Partial<ComputeVmRow>,
) {
  if (
    !Object.keys(updates).some((key) => UPDATABLE_COMPUTE_VM_COLUMNS.has(key))
  )
    return await getComputeVmById(id);
  return await updateComputeVmWith(pool(), id, updates);
}

/** `fn` in a transaction, with the VM's row locked, as it is now. */
export async function withLockedComputeVm<T>(
  id: string,
  fn: (client: PoolClient, vm: ComputeVmRow | undefined) => Promise<T>,
): Promise<T> {
  const client = await pool().connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query<ComputeVmRow>(
      "SELECT * FROM compute_vms WHERE id=$1 FOR UPDATE",
      [id],
    );
    const result = await fn(client, rows[0]);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

/** updateComputeVm, applied only if `applies` holds for the row as it is
 * now: the row is locked while `applies` and `updates` read it, so a
 * concurrent intent (e.g. an owner's delete or start) is never overwritten.
 * Returns the row as written, or as found when it did not apply. */
export async function updateComputeVmIf(
  id: string,
  applies: (vm: ComputeVmRow) => boolean,
  updates: (vm: ComputeVmRow) => Partial<ComputeVmRow>,
): Promise<{ vm: ComputeVmRow | undefined; applied: boolean }> {
  return await withLockedComputeVm(id, async (client, current) => {
    if (!current || !applies(current)) return { vm: current, applied: false };
    const vm = await updateComputeVmWith(client, id, updates(current));
    return { vm, applied: true };
  });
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
    /** when, if it isn't now */
    stopped?: boolean | Date;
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
  if (updates.stopped) {
    values.push(updates.stopped instanceof Date ? updates.stopped : new Date());
    sets.push(`stopped_at=COALESCE(stopped_at,$${values.length})`);
  }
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
  /** Record it only if this VM has no event with the same idempotency key
   * yet: a retried step that records it again does not append twice. */
  once?: boolean;
}) {
  await pool().query(
    `INSERT INTO compute_resource_events (
       id, resource_kind, resource_id, owner_account_id, project_id,
       actor_account_id, actor_kind, action, idempotency_key, old_state,
       new_state, status, details, created_at
     ) SELECT $1,'vm',$2::uuid,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,NOW()
       WHERE NOT $13::boolean OR NOT EXISTS (
         SELECT 1 FROM compute_resource_events
          WHERE resource_id=$2::uuid AND idempotency_key=$8
       )`,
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
      opts.once === true,
    ],
  );
}

/** The id of the new work, or undefined if such work is already queued or runs. */
export async function enqueueComputeWork(
  opts: {
    resource_kind?: "vm" | "volume";
    resource_id: string;
    action: string;
    idempotency_key: string;
    payload?: Record<string, any>;
    not_before?: Date;
  },
  { client }: { client?: PoolClient } = {},
) {
  const id = randomUUID();
  const { rowCount } = await (client ?? pool()).query(
    `INSERT INTO compute_resource_work (
       id, resource_kind, resource_id, action, idempotency_key, payload,
       state, attempt, not_before, created_at, updated_at
     )
     SELECT $1,$7,$2,$3,$4,$5,'queued',0,$6,NOW(),NOW()
     WHERE NOT EXISTS (
       SELECT 1 FROM compute_resource_work
       WHERE resource_id=$2 AND action=$3 AND state IN ('queued','in_progress')
     )`,
    [
      id,
      opts.resource_id,
      opts.action,
      opts.idempotency_key,
      opts.payload ?? {},
      opts.not_before ?? null,
      opts.resource_kind ?? "vm",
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

export async function enqueueExpiredComputeVms(limit = 100) {
  const { rows } = await pool().query<{ id: string }>(
    `UPDATE compute_vms
     SET desired_state='deleted', state='deleting', updated_at=NOW(),
         error='lease expired'
     -- (an array, not IN: that can run the subquery again, past its limit)
     WHERE id = ANY(ARRAY(
       SELECT id FROM compute_vms
       WHERE deleted_at IS NULL AND expires_at IS NOT NULL
         AND expires_at <= NOW()
         AND ${COMPUTE_VM_V2_SQL}
         AND ${DELETE_IS_DUE_SQL}
       -- (first those that expired just now, then the tried ones in turn: their
       -- delete can fail for long)
       ORDER BY desired_state='deleted', updated_at LIMIT $1
       FOR UPDATE SKIP LOCKED
     ))
     RETURNING id`,
    [limit],
  );
  for (const { id } of rows) {
    await enqueueComputeWork({
      resource_id: id,
      action: "delete",
      idempotency_key: `expire:${id}`,
    });
  }
  return rows.length;
}

export async function enqueueComputeEmergencyStops(limit = 100) {
  const { rows } = await pool().query<{ id: string }>(
    `UPDATE compute_vms
     SET desired_state='stopped', updated_at=NOW(),
         error='site-wide emergency stop requested'
     -- (an array: as a subquery it can be run again for each row, and then take
     --  more than the limit)
     WHERE id = ANY(ARRAY(
       SELECT id FROM compute_vms
       WHERE deleted_at IS NULL AND desired_state='running'
         AND ${COMPUTE_VM_V2_SQL}
       ORDER BY updated_at ASC LIMIT $1 FOR UPDATE SKIP LOCKED
     ))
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

/** VMs with a queued admin alert that is due, deleted and expired ones
 * included, the earliest due first (an alert that keeps failing is tried
 * again after a backoff, so it does not take every batch). Alerts in
 * `inFlight` (`<vm id>:<alert key>`) do not count, before the limit applies;
 * another alert of the same VM still does. The partial index
 * compute_vms_queued_alerts keeps this proportional to the queue.
 *
 * next_attempt_at is compared as the ISO UTC text it is written as: anything
 * else is due now, and never fails the query for the other VMs. */
export async function listComputeVmsWithQueuedAlerts(
  limit = 100,
  inFlight: string[] = [],
) {
  const { rows } = await pool().query<ComputeVmRow>(
    `SELECT vm.* FROM compute_vms vm
       CROSS JOIN LATERAL (
         SELECT MIN(CASE WHEN alert->>'next_attempt_at' ~
                      '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$'
                    THEN alert->>'next_attempt_at' ELSE '' END
                    COLLATE "C") AS due
           FROM jsonb_array_elements(vm.metadata->'pending_alerts') AS alert
          WHERE NOT (vm.id::text || ':' || (alert->>'key') = ANY($2::text[]))
       ) queued
      WHERE vm.metadata ? 'pending_alerts'
        AND queued.due <= to_char(NOW() AT TIME ZONE 'UTC',
                                  'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') COLLATE "C"
      ORDER BY queued.due ASC, vm.id LIMIT $1`,
    [limit, inFlight],
  );
  return rows;
}

/** The next deleted VM (by id) whose billing is still to be closed. Without
 * one whose work is unfinished (its delete closes it, or repeats), and
 * course-funded ones (settled on their own). One without a billing state can
 * have an open purchase (made just before that write). The partial index
 * compute_vms_deleted_unclosed_billing keeps this proportional to these VMs. */
export async function nextDeletedComputeVmWithUnclosedBilling(
  after = "00000000-0000-0000-0000-000000000000",
): Promise<ComputeVmRow | undefined> {
  const { rows } = await pool().query<ComputeVmRow>(
    `SELECT * FROM compute_vms AS vm
      WHERE deleted_at IS NOT NULL AND billing_state IS DISTINCT FROM 'closed'
        AND id > $1
        AND ${COMPUTE_VM_V2_SQL}
        AND metadata#>>'{billing,course_funding}' IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM compute_resource_work AS work
           WHERE work.resource_id=vm.id AND work.state IN ('queued','in_progress')
        )
      ORDER BY id LIMIT 1`,
    [after],
  );
  return rows[0];
}

/** VMs with a stop after provision failures still unfinished (marked):
 * meant to stay stopped, not deleted. */
export async function listComputeVmsWithUnfinishedGiveUp() {
  const { rows } = await pool().query<ComputeVmRow>(
    `SELECT * FROM compute_vms
      WHERE deleted_at IS NULL
        AND desired_state='stopped'
        AND ${COMPUTE_VM_V2_SQL}
        AND COALESCE(metadata->'provision_failures'->>'stop_requested', '') = 'true'
      ORDER BY updated_at`,
  );
  return rows;
}

/** VMs asked to stop that may not have, or that are noted as such, also by
 * their delete. */
export async function listComputeVmsWithUnconfirmedStop() {
  const { rows } = await pool().query<ComputeVmRow>(
    `SELECT * FROM compute_vms
      WHERE deleted_at IS NULL
        AND ${COMPUTE_VM_V2_SQL}
        AND (
          (desired_state='stopped' AND state <> 'stopped')
          OR (desired_state<>'running' AND metadata ? '${UNCONFIRMED_STOP}')
        )`,
  );
  return rows;
}

// A failed write to a project (compute_vm_project_access access) has waited
// out its backoff: projectAccessSyncBackoffMs in the worker.
const PROJECT_SSH_CONFIG_DUE_SQL = `(
  COALESCE((access.metadata->>'sync_failures')::int, 0) = 0
  OR access.updated_at + LEAST(
       1800, 60 * 2 ^ LEAST((access.metadata->>'sync_failures')::int - 1, 16)
     ) * INTERVAL '1 second' <= NOW()
)`;

/** VMs of this bay deleted in the last week whose entry in some project's SSH
 * config is not known to be removed, and is due to be tried (again). A grant
 * without an ssh_config is one that no sync since that was added has reached:
 * its project may well have an entry. */
export async function listDeletedVmsWithProjectSshConfig(limit = 20) {
  const { rows } = await pool().query<ComputeVmRow>(
    `SELECT vm.* FROM compute_vms vm
      WHERE vm.deleted_at > NOW() - INTERVAL '7 days' AND vm.owning_bay_id=$2
        AND ${COMPUTE_VM_V2_SQL}
        AND EXISTS (
          SELECT 1 FROM compute_vm_project_access access
           WHERE access.vm_id=vm.id AND access.state <> 'revoked'
             AND COALESCE(access.metadata->>'ssh_config', '') <> 'none'
             AND ${PROJECT_SSH_CONFIG_DUE_SQL}
        )
      ORDER BY vm.deleted_at LIMIT $1`,
    [limit, getConfiguredBayId()],
  );
  return rows;
}

export async function enqueueComputeReconciliation(limit = 100) {
  const { rows } = await pool().query<{ id: string }>(
    `SELECT id FROM compute_vms
     WHERE deleted_at IS NULL AND (expires_at IS NULL OR expires_at > NOW())
       AND ${COMPUTE_VM_V2_SQL}
       AND ${DELETE_IS_DUE_SQL}
       -- An intentional stop on a provider whose stop does not keep the
       -- instance (e.g. Nebius) deletes it while retaining its disks.
       -- Provider inventory still detects an unexpected live instance.
       AND (
         NOT (provider = ANY($2::text[]) AND desired_state='stopped' AND state='stopped')
         -- except a stop after provision failures that is not finished
         -- (still marked): it is reconciled, so that it finishes
         OR COALESCE(metadata->'provision_failures'->>'stop_requested', '') = 'true'
         -- and one with a running charge, or a stop, still to settle, or
         -- with nothing billed (a funding switch that was interrupted)
         OR COALESCE(billing_state, '') IN
              ('running', 'site-funded-running', 'transitioning', 'closed')
         OR metadata ? 'pending_stop_settlement'
         -- and one whose stop is not confirmed, until a look confirms it
         OR metadata ? '${UNCONFIRMED_STOP}'
         -- and, for a day, until each project's SSH config is confirmed to
         -- say that the VM is stopped (projectSshConfigOutdated)
         OR (
           COALESCE(stopped_at, NOW()) > NOW() - INTERVAL '24 hours'
           AND EXISTS (
             SELECT 1 FROM compute_vm_project_access access
              WHERE access.vm_id=compute_vms.id AND access.revoked_at IS NULL
                AND NULLIF(BTRIM(access.ssh_public_key), '') IS NOT NULL
                AND COALESCE(access.metadata->>'ssh_config', '') <> 'stopped'
                AND ${PROJECT_SSH_CONFIG_DUE_SQL}
           )
         )
       )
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
