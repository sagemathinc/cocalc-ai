/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The hub's record of a managed VM's cloud /home volumes
// (compute_cloud_volumes). Rows live in the owning bay's database: the bay
// that owns the VM mints the volume's credentials and records its pushes.
//
// Invariants kept here, in SQL, not only in the worker:
// - one volume per role per VM (unique index);
// - a push is recorded only on top of the HEAD the hub last confirmed, and
//   a generation never goes backwards (else the push was out of order or
//   someone else pushed: the caller alerts, never overwrites);
// - a volume may be pushed only from the VM instance whose restore of it
//   completed (restored_instance), so a fresh instance can never push a
//   half-restored or empty tree;
// - a restore is recorded, and an instance released, only by the worker
//   attempt that still holds the VM's work lease, and a restore only for the
//   VM's current instance generation: a late write from a reclaimed attempt
//   can't replace its successor's marker.

import { randomBytes, randomUUID } from "node:crypto";
import getPool from "@cocalc/database/pool";
import {
  decryptSecretStorageValue,
  encryptSecretStorageValue,
} from "@cocalc/database/settings/secret-settings";
import { isEncryptedSecretSettingValue } from "@cocalc/util/secret-settings-crypto";
import {
  ComputeWorkLeaseLostError,
  currentComputeWorkLease,
  computeWorkLeaseSql,
  markCurrentComputeWorkLeaseLost,
} from "../work-lease";
import { sanitizeSbCloudText, type CloudVolumeRole } from "./sb-cloud";

/** deleting: crypto-shredded (no password), its R2 objects being removed
 * (deletion.ts) */
export type CloudVolumeRowState = "new" | "ready" | "error" | "deleting";

export interface CloudVolume {
  id: string;
  vm_id: string | null;
  owner_account_id: string;
  owning_bay_id: string;
  role: CloudVolumeRole;
  bucket: string;
  state: CloudVolumeRowState;
  head_snapshot: string | null;
  head_generation: number | null;
  restored_instance: string | null;
  last_restore_at: Date | null;
  last_push_at: Date | null;
  last_push_bytes: number | null;
  /** how long the last successful push took */
  last_push_ms: number | null;
  last_push_error_at: Date | null;
  error: string | null;
  /** the last instance whose restore completed (never cleared) */
  last_restored_instance: string | null;
  /** the instance whose copy was saved at stop (or discarded) and released */
  released_instance: string | null;
  restore_failed_instance: string | null;
  restore_failed_at: Date | null;
  restore_failures: number;
  /** the final save before stop, for stop_instance */
  stop_instance: string | null;
  stop_requested_at: Date | null;
  stop_attempt_at: Date | null;
  stop_blocked: CloudHomeStopBlock | null;
  discard_requested_at: Date | null;
  discard_requested_by: string | null;
  push_skipped_since: Date | null;
}

/** Why a final save waits for the owner. */
export type CloudHomeStopBlock = "stale" | "repair" | "unsaved" | "budget";

const COLUMNS = `id, vm_id, owner_account_id, owning_bay_id, role, bucket, state,
  head_snapshot, head_generation, restored_instance, last_restore_at,
  last_push_at, last_push_bytes, last_push_ms, last_push_error_at, error,
  last_restored_instance, released_instance, restore_failed_instance,
  restore_failed_at, restore_failures, stop_instance, stop_requested_at,
  stop_attempt_at, stop_blocked, discard_requested_at, discard_requested_by,
  push_skipped_since`;

const ROLES: CloudVolumeRole[] = ["home", "ckpt", "base"];

/** The AAD binding a password to its row: a ciphertext copied to another
 * row (or bay) doesn't decrypt. */
export function cloudVolumePasswordAad(v: {
  id: string;
  role: string;
  owning_bay_id: string;
}): string {
  return `sb-cloud-volume:v1:${v.id}:${v.role}:${v.owning_bay_id}`;
}

function fromRow(row: any): CloudVolume {
  return {
    ...row,
    head_generation:
      row.head_generation == null ? null : Number(row.head_generation),
    last_push_bytes:
      row.last_push_bytes == null ? null : Number(row.last_push_bytes),
    last_push_ms: row.last_push_ms == null ? null : Number(row.last_push_ms),
    restore_failures: Number(row.restore_failures ?? 0),
  };
}

/** A VM instance id is `<vm id>:g<instance generation>` (cloudHomeInstance). */
export function parseCloudHomeInstance(
  instance: string,
): { vm_id: string; generation: number } | undefined {
  const m = /^([0-9a-f-]{36}):g(\d{1,15})$/.exec(`${instance ?? ""}`);
  return m ? { vm_id: m[1], generation: Number(m[2]) } : undefined;
}

function requireInstance(instance: string) {
  const parsed = parseCloudHomeInstance(instance);
  if (!parsed) throw new Error("invalid cloud /home VM instance");
  return parsed;
}

/** An UPDATE of compute_cloud_volumes fenced by the current work lease (if
 * this runs under one): a write from an attempt whose lease was reclaimed
 * changes nothing and throws ComputeWorkLeaseLostError. `sql` is the UPDATE
 * without RETURNING; its WHERE clause is extended. Returns the rows changed. */
async function fencedVolumeUpdate(
  sql: string,
  params: unknown[],
): Promise<number> {
  const lease = computeWorkLeaseSql(params.length + 1);
  const { rowCount } = await getPool().query(
    `${lease.cte} ${sql}${lease.clause}`,
    [...params, ...lease.values],
  );
  if (rowCount) return rowCount;
  const current = currentComputeWorkLease();
  if (current) {
    const { rows } = await getPool().query(
      `SELECT 1 FROM compute_resource_work
        WHERE id=$1 AND state='in_progress' AND locked_by=$2 AND attempt=$3`,
      [current.id, current.worker_id, current.attempt],
    );
    if (!rows.length) {
      markCurrentComputeWorkLeaseLost();
      throw new ComputeWorkLeaseLostError();
    }
  }
  return 0;
}

/** The VM's volume for a role, created (with a new random password) if it
 * doesn't exist yet. */
export async function ensureCloudVolume({
  vm_id,
  owner_account_id,
  owning_bay_id,
  role,
  bucket,
}: {
  vm_id: string;
  owner_account_id: string;
  owning_bay_id: string;
  role: CloudVolumeRole;
  bucket: string;
}): Promise<CloudVolume> {
  if (!ROLES.includes(role)) throw new Error("invalid cloud volume role");
  const existing = await getVmCloudVolume(vm_id, role);
  if (existing) return existing;
  const id = randomUUID();
  const password_encrypted = await encryptSecretStorageValue(
    cloudVolumePasswordAad({ id, role, owning_bay_id }),
    randomBytes(32).toString("base64url"),
  );
  // A concurrent first call keeps whichever row was stored first.
  await getPool().query(
    `INSERT INTO compute_cloud_volumes
       (id, vm_id, owner_account_id, owning_bay_id, role, bucket,
        password_encrypted, state, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'new', NOW(), NOW())
     ON CONFLICT (vm_id, role) DO NOTHING`,
    [
      id,
      vm_id,
      owner_account_id,
      owning_bay_id,
      role,
      bucket,
      password_encrypted,
    ],
  );
  const stored = await getVmCloudVolume(vm_id, role);
  if (!stored) throw new Error("cloud volume was not stored");
  return stored;
}

export async function getVmCloudVolume(
  vm_id: string,
  role: CloudVolumeRole,
): Promise<CloudVolume | undefined> {
  const { rows } = await getPool().query(
    `SELECT ${COLUMNS} FROM compute_cloud_volumes WHERE vm_id=$1 AND role=$2`,
    [vm_id, role],
  );
  return rows[0] ? fromRow(rows[0]) : undefined;
}

export async function getVmCloudVolumes(vm_id: string): Promise<CloudVolume[]> {
  const { rows } = await getPool().query(
    `SELECT ${COLUMNS} FROM compute_cloud_volumes WHERE vm_id=$1
      ORDER BY CASE role WHEN 'home' THEN 0 WHEN 'ckpt' THEN 1 ELSE 2 END`,
    [vm_id],
  );
  return rows.map(fromRow);
}

/** The volume's password, decrypted only for the caller (which passes it to
 * the VM on stdin). */
export async function getCloudVolumePassword(
  volume: Pick<CloudVolume, "id" | "role" | "owning_bay_id">,
): Promise<string> {
  const { rows } = await getPool().query(
    "SELECT password_encrypted FROM compute_cloud_volumes WHERE id=$1",
    [volume.id],
  );
  const value = rows[0]?.password_encrypted;
  if (!value || !isEncryptedSecretSettingValue(value)) {
    throw new Error(
      `cloud volume ${volume.id.slice(0, 8)} has no encrypted password`,
    );
  }
  const { value: password } = await decryptSecretStorageValue(
    cloudVolumePasswordAad(volume),
    value,
  );
  if (!password) throw new Error("cloud volume password is empty");
  return password;
}

export type RecordRestoreResult =
  | "recorded"
  | "head-behind"
  | "not-ready"
  | "superseded";

/** A restore (pull) of the volume exited 0 on this VM instance, at this
 * HEAD (null for an empty, just-created repository). Pushes from that
 * instance are allowed from now on, unless the restored HEAD is behind the
 * one the hub last confirmed: that is a rollback (or a missing HEAD), and
 * the volume must not be pushed over it. Recorded only for the VM's current
 * instance generation, under the current work lease ("superseded": the VM
 * moved on to another instance meanwhile). */
export async function recordCloudVolumeRestore({
  id,
  instance,
  head_snapshot,
  head_generation,
}: {
  id: string;
  instance: string;
  head_snapshot: string | null;
  head_generation: number | null;
}): Promise<RecordRestoreResult> {
  const { vm_id, generation } = requireInstance(instance);
  const rowCount = await fencedVolumeUpdate(
    `UPDATE compute_cloud_volumes
        SET restored_instance=$2, last_restored_instance=$2,
            released_instance=NULL, last_restore_at=NOW(), updated_at=NOW(),
            head_snapshot=$3, head_generation=$4, error=NULL,
            restore_failed_instance=NULL, restore_failed_at=NULL,
            restore_failures=0, stop_instance=NULL, stop_requested_at=NULL,
            stop_attempt_at=NULL, stop_blocked=NULL,
            discard_requested_at=NULL, discard_requested_by=NULL,
            push_skipped_since=NULL
      WHERE id=$1 AND state='ready' AND vm_id=$5::uuid
        AND EXISTS (SELECT 1 FROM compute_vms vm
                     WHERE vm.id=$5::uuid AND vm.instance_generation=$6
                       AND vm.deleted_at IS NULL)
        AND (($4::bigint IS NULL AND head_generation IS NULL)
             OR $4::bigint >= COALESCE(head_generation, -1))`,
    [id, instance, head_snapshot, head_generation, vm_id, generation],
  );
  if (rowCount) return "recorded";
  const { rows } = await getPool().query(
    `SELECT v.state,
            EXISTS (SELECT 1 FROM compute_vms vm
                     WHERE vm.id=$2::uuid AND vm.instance_generation=$3
                       AND vm.deleted_at IS NULL) AS current
       FROM compute_cloud_volumes v WHERE v.id=$1 AND v.vm_id=$2::uuid`,
    [id, vm_id, generation],
  );
  if (!rows[0] || rows[0].state !== "ready") return "not-ready";
  if (!rows[0].current) return "superseded";
  return "head-behind";
}

/** A restore of the volume failed on this instance: the VM is stopped (never
 * ready with an empty /home) and isn't retried until the owner starts it
 * again. Counts the failures since the last successful restore. */
export async function recordCloudVolumeRestoreFailure({
  id,
  instance,
  error,
}: {
  id: string;
  instance: string;
  error: string;
}): Promise<number> {
  const { rows } = await getPool().query(
    `UPDATE compute_cloud_volumes
        SET restore_failed_instance=$2, restore_failed_at=NOW(),
            restore_failures=COALESCE(restore_failures, 0) + 1,
            error=$3, updated_at=NOW()
      WHERE id=$1 RETURNING restore_failures`,
    [id, instance, sanitizeVolumeError(error, "restoring /home failed")],
  );
  return Number(rows[0]?.restore_failures ?? 0);
}

/** The owner starts the VM again: a failed restore is retried (the count
 * stays, for the owner and ops, until a restore succeeds). */
export async function clearCloudVolumeRestoreFailure(
  vm_id: string,
): Promise<void> {
  await getPool().query(
    `UPDATE compute_cloud_volumes
        SET restore_failed_instance=NULL, updated_at=NOW()
      WHERE vm_id=$1 AND restore_failed_instance IS NOT NULL`,
    [vm_id],
  );
}

/** The volume's repository was created (sb-cloud init exited 0). */
export async function recordCloudVolumeInitialized(id: string): Promise<void> {
  await getPool().query(
    `UPDATE compute_cloud_volumes SET state='ready', error=NULL, updated_at=NOW()
      WHERE id=$1 AND state='new'`,
    [id],
  );
}

/** Whether a push from this instance is allowed: only after this
 * instance's own restore of the volume completed, never for base. */
export function cloudVolumePushAllowed(
  volume: Pick<CloudVolume, "role" | "restored_instance" | "state">,
  instance: string,
): boolean {
  return (
    volume.role !== "base" &&
    volume.state === "ready" &&
    !!instance &&
    volume.restored_instance === instance
  );
}

export type RecordPushResult =
  | "recorded"
  | "read-only"
  | "not-restored"
  | "head-moved";

/** Record a confirmed push. It is applied only if the push started from
 * the HEAD the hub last confirmed (base_generation), went forward, and came
 * from the instance that restored the volume. */
export async function recordCloudVolumePush({
  id,
  instance,
  base_generation,
  head_snapshot,
  head_generation,
  bytes_added,
  duration_ms,
}: {
  id: string;
  instance: string;
  /** the hub's head_generation when the push started (null: first push) */
  base_generation: number | null;
  head_snapshot: string;
  head_generation: number;
  bytes_added: number;
  /** how long the push took */
  duration_ms: number;
}): Promise<RecordPushResult> {
  const { rowCount } = await getPool().query(
    `UPDATE compute_cloud_volumes
        SET head_snapshot=$4, head_generation=$5, last_push_at=NOW(),
            last_push_bytes=$6, last_push_ms=$7, error=NULL,
            push_skipped_since=NULL, updated_at=NOW()
      WHERE id=$1 AND role <> 'base' AND state='ready'
        AND restored_instance=$2
        AND head_generation IS NOT DISTINCT FROM $3::bigint
        AND $5::bigint > COALESCE(head_generation, -1)`,
    [
      id,
      instance,
      base_generation,
      head_snapshot,
      head_generation,
      bytes_added,
      durationMs(duration_ms),
    ],
  );
  if (rowCount) return "recorded";
  return await pushNotRecorded(id, instance);
}

function durationMs(ms: number): number {
  return Number.isFinite(ms) && ms > 0 ? Math.round(ms) : 0;
}

/** A push from this instance found nothing new to save (sb-cloud kept the
 * confirmed HEAD): /home is saved as of now, so the save is recorded as a
 * successful one that added nothing. Only on top of the exact confirmed HEAD
 * (generation and snapshot) and from the instance that restored the volume,
 * like a real push; anything else is not a save. */
export async function recordCloudVolumeUnchangedPush({
  id,
  instance,
  base_generation,
  head_snapshot,
  duration_ms,
}: {
  id: string;
  instance: string;
  base_generation: number | null;
  /** the HEAD snapshot the push reported (must be the confirmed one) */
  head_snapshot: string | null;
  duration_ms: number;
}): Promise<RecordPushResult> {
  const { rowCount } = await getPool().query(
    `UPDATE compute_cloud_volumes
        SET last_push_at=NOW(), last_push_bytes=0, last_push_ms=$4,
            error=NULL, push_skipped_since=NULL, updated_at=NOW()
      WHERE id=$1 AND role <> 'base' AND state='ready'
        AND restored_instance=$2
        AND head_generation IS NOT DISTINCT FROM $3::bigint
        AND head_snapshot IS NOT DISTINCT FROM $5::text`,
    [id, instance, base_generation, durationMs(duration_ms), head_snapshot],
  );
  if (rowCount) return "recorded";
  return await pushNotRecorded(id, instance);
}

async function pushNotRecorded(
  id: string,
  instance: string,
): Promise<Exclude<RecordPushResult, "recorded">> {
  const { rows } = await getPool().query(
    "SELECT role, restored_instance, state FROM compute_cloud_volumes WHERE id=$1",
    [id],
  );
  const row = rows[0];
  if (row?.role === "base") return "read-only";
  if (!row || row.state !== "ready" || row.restored_instance !== instance) {
    return "not-restored";
  }
  return "head-moved";
}

function sanitizeVolumeError(error: string, fallback: string): string {
  return sanitizeSbCloudText(`${error ?? ""}`).slice(0, 2000) || fallback;
}

/** A push failed: its message (sanitized again here: it is shown to the
 * owner) and when. */
export async function recordCloudVolumePushFailure(
  id: string,
  error: string,
): Promise<void> {
  await getPool().query(
    `UPDATE compute_cloud_volumes
        SET error=$2, last_push_error_at=NOW(), updated_at=NOW()
      WHERE id=$1`,
    [id, sanitizeVolumeError(error, "save failed")],
  );
}

/** This VM instance's copy of its volumes is done with: saved by the final
 * push before stop, discarded by the owner, or lost with a server that is
 * gone. No instance may push until the next one restores. Only the marker
 * of this instance is released (never a successor's), under the current
 * work lease. Returns how many volumes it released. */
export async function releaseCloudVolumeInstance(
  vm_id: string,
  instance: string,
): Promise<number> {
  requireInstance(instance);
  return await fencedVolumeUpdate(
    `UPDATE compute_cloud_volumes
        SET restored_instance=NULL, released_instance=$2, updated_at=NOW()
      WHERE vm_id=$1 AND restored_instance=$2`,
    [vm_id, instance],
  );
}

/** Sanitized like a push failure's: callers pass VM stderr and the secrets
 * writer's error text. */
export async function setCloudVolumeError(
  id: string,
  error: string,
): Promise<void> {
  await getPool().query(
    `UPDATE compute_cloud_volumes SET error=$2, updated_at=NOW() WHERE id=$1`,
    [id, sanitizeVolumeError(error, "error")],
  );
}

/** The final save before stop of this instance is being attempted: its time
 * budget counts from the first attempt (kept across retries and worker
 * restarts). Returns the home volume as it is now. */
export async function beginCloudHomeFinalSave(
  vm_id: string,
  instance: string,
): Promise<CloudVolume | undefined> {
  const { rows } = await getPool().query(
    `UPDATE compute_cloud_volumes
        SET stop_requested_at=CASE WHEN stop_instance IS NOT DISTINCT FROM $2
                                   THEN COALESCE(stop_requested_at, NOW())
                                   ELSE NOW() END,
            stop_blocked=CASE WHEN stop_instance IS NOT DISTINCT FROM $2
                              THEN stop_blocked END,
            discard_requested_at=CASE WHEN stop_instance IS NOT DISTINCT FROM $2
                                      THEN discard_requested_at END,
            discard_requested_by=CASE WHEN stop_instance IS NOT DISTINCT FROM $2
                                      THEN discard_requested_by END,
            stop_instance=$2, updated_at=NOW()
      WHERE vm_id=$1 AND role='home'
      RETURNING ${COLUMNS}`,
    [vm_id, instance],
  );
  return rows[0] ? fromRow(rows[0]) : undefined;
}

/** A final save attempt is starting now. */
export async function recordCloudHomeFinalSaveAttempt(
  vm_id: string,
  instance: string,
): Promise<void> {
  await getPool().query(
    `UPDATE compute_cloud_volumes SET stop_attempt_at=NOW(), updated_at=NOW()
      WHERE vm_id=$1 AND role='home' AND stop_instance=$2`,
    [vm_id, instance],
  );
}

/** The final save waits for the owner (why, and the message shown). Returns
 * true if it wasn't already waiting for this reason (notify the owner). */
export async function blockCloudHomeFinalSave(
  vm_id: string,
  instance: string,
  block: CloudHomeStopBlock,
  error: string,
): Promise<boolean> {
  const { rows } = await getPool().query(
    `WITH before AS (
       SELECT stop_blocked FROM compute_cloud_volumes
        WHERE vm_id=$1 AND role='home' AND stop_instance=$2)
     UPDATE compute_cloud_volumes
        SET stop_blocked=$3, error=$4, updated_at=NOW()
      WHERE vm_id=$1 AND role='home' AND stop_instance=$2
      RETURNING (SELECT stop_blocked FROM before) AS previous`,
    [vm_id, instance, block, sanitizeVolumeError(error, "saving failed")],
  );
  return !!rows.length && rows[0].previous !== block;
}

/** The owner chose "Stop and discard unsaved changes" for the instance whose
 * final save waits for them. Returns false if there is no such wait (e.g.
 * the save succeeded meanwhile, or another instance runs now). */
export async function requestCloudHomeDiscard({
  vm_id,
  instance,
  account_id,
}: {
  vm_id: string;
  instance: string;
  account_id: string;
}): Promise<boolean> {
  const { rowCount } = await getPool().query(
    `UPDATE compute_cloud_volumes
        SET discard_requested_at=NOW(), discard_requested_by=$3,
            updated_at=NOW()
      WHERE vm_id=$1 AND role='home' AND stop_instance=$2
        AND stop_blocked IS NOT NULL`,
    [vm_id, instance, account_id],
  );
  return !!rowCount;
}

/** The owner wants the VM running again instead of the stop: the final
 * save's state for this instance is dropped. Returns true if there was one
 * (the user's SSH access must then be restored). */
export async function cancelCloudHomeFinalSave(
  vm_id: string,
  instance: string,
): Promise<boolean> {
  const { rowCount } = await getPool().query(
    `UPDATE compute_cloud_volumes
        SET stop_instance=NULL, stop_requested_at=NULL, stop_attempt_at=NULL,
            stop_blocked=NULL, discard_requested_at=NULL,
            discard_requested_by=NULL, updated_at=NOW()
      WHERE vm_id=$1 AND role='home' AND stop_instance=$2`,
    [vm_id, instance],
  );
  return !!rowCount;
}

/** Periodic saves of the volume are being skipped (a checkpoint is being
 * written): when that started, kept until the next save. */
export async function recordCloudVolumePushSkipped(id: string): Promise<Date> {
  const { rows } = await getPool().query(
    `UPDATE compute_cloud_volumes
        SET push_skipped_since=COALESCE(push_skipped_since, NOW())
      WHERE id=$1 RETURNING push_skipped_since`,
    [id],
  );
  return rows[0]?.push_skipped_since ?? new Date();
}
