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
//   half-restored or empty tree.

import { randomBytes, randomUUID } from "node:crypto";
import getPool from "@cocalc/database/pool";
import {
  decryptSecretStorageValue,
  encryptSecretStorageValue,
} from "@cocalc/database/settings/secret-settings";
import { isEncryptedSecretSettingValue } from "@cocalc/util/secret-settings-crypto";
import { sanitizeSbCloudText, type CloudVolumeRole } from "./sb-cloud";

export type CloudVolumeRowState = "new" | "ready" | "error";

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
}

const COLUMNS = `id, vm_id, owner_account_id, owning_bay_id, role, bucket, state,
  head_snapshot, head_generation, restored_instance, last_restore_at,
  last_push_at, last_push_bytes, last_push_ms, last_push_error_at, error`;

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
  };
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

export type RecordRestoreResult = "recorded" | "head-behind" | "not-ready";

/** A restore (pull) of the volume exited 0 on this VM instance, at this
 * HEAD (null for an empty, just-created repository). Pushes from that
 * instance are allowed from now on, unless the restored HEAD is behind the
 * one the hub last confirmed: that is a rollback (or a missing HEAD), and
 * the volume must not be pushed over it. */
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
  if (!instance) throw new Error("restore needs the VM instance");
  const { rowCount } = await getPool().query(
    `UPDATE compute_cloud_volumes
        SET restored_instance=$2, last_restore_at=NOW(), updated_at=NOW(),
            head_snapshot=$3, head_generation=$4, error=NULL
      WHERE id=$1 AND state='ready'
        AND (($4::bigint IS NULL AND head_generation IS NULL)
             OR $4::bigint >= COALESCE(head_generation, -1))`,
    [id, instance, head_snapshot, head_generation],
  );
  if (rowCount) return "recorded";
  const { rows } = await getPool().query(
    "SELECT state FROM compute_cloud_volumes WHERE id=$1",
    [id],
  );
  return rows[0]?.state === "ready" ? "head-behind" : "not-ready";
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
            last_push_bytes=$6, last_push_ms=$7, error=NULL, updated_at=NOW()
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

function durationMs(ms: number): number {
  return Number.isFinite(ms) && ms > 0 ? Math.round(ms) : 0;
}

/** A push from this instance found nothing new to save (sb-cloud kept the
 * confirmed HEAD): /home is saved as of now, so the save is recorded as a
 * successful one that added nothing. Only on top of the confirmed HEAD and
 * from the instance that restored the volume, like a real push. */
export async function recordCloudVolumeUnchangedPush({
  id,
  instance,
  base_generation,
  duration_ms,
}: {
  id: string;
  instance: string;
  base_generation: number | null;
  duration_ms: number;
}): Promise<boolean> {
  const { rowCount } = await getPool().query(
    `UPDATE compute_cloud_volumes
        SET last_push_at=NOW(), last_push_bytes=0, last_push_ms=$4,
            error=NULL, updated_at=NOW()
      WHERE id=$1 AND role <> 'base' AND state='ready'
        AND restored_instance=$2
        AND head_generation IS NOT DISTINCT FROM $3::bigint`,
    [id, instance, base_generation, durationMs(duration_ms)],
  );
  return !!rowCount;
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
    [id, sanitizeSbCloudText(error).slice(0, 2000) || "save failed"],
  );
}

/** The VM's instance is gone (stopped or deleted): no instance may push
 * until its own restore completes. */
export async function clearCloudVolumeInstances(vm_id: string): Promise<void> {
  await getPool().query(
    `UPDATE compute_cloud_volumes SET restored_instance=NULL, updated_at=NOW()
      WHERE vm_id=$1`,
    [vm_id],
  );
}

export async function setCloudVolumeError(
  id: string,
  error: string,
): Promise<void> {
  await getPool().query(
    `UPDATE compute_cloud_volumes SET error=$2, updated_at=NOW() WHERE id=$1`,
    [id, error.slice(0, 2000)],
  );
}
