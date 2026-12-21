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
import getLogger from "@cocalc/backend/logger";
import getPool from "@cocalc/database/pool";
import {
  inTransaction,
  recordMeterEvent,
  VOLUME_ESTIMATE_SQL,
  type MeterWriter,
} from "./meter";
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
import { scheduledStopLockKey } from "../vm-lock";
import { sanitizeSbCloudText, type CloudVolumeRole } from "./sb-cloud";

/** deleting: crypto-shredded (no password), its R2 objects being removed
 * (deletion.ts) */
export type CloudVolumeRowState = "new" | "ready" | "error" | "deleting";

/** Where a new cloud volume is stored. */
export interface CloudVolumePlacement {
  bucket: string;
  region: string;
}

export interface CloudVolume {
  id: string;
  vm_id: string | null;
  owner_account_id: string;
  owning_bay_id: string;
  role: CloudVolumeRole;
  /** the bucket recorded when the volume was created: every start, save,
   * restore and delete uses this, never the current settings */
  bucket: string;
  /** its R2 region, fixed at creation (null: from before per-region
   * buckets) */
  region: string | null;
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
  /** the repository's size from the last retention run (hub-side) */
  stored_bytes: number | null;
  /** what confirmed saves added since stored_bytes was measured */
  pushed_bytes_since_measured: number | null;
  /** owner-requested saves so far, and the latest one a finished save
   * covered */
  save_request_seq: number;
  save_done_seq: number;
}

/** Why a final save waits for the owner. */
export type CloudHomeStopBlock = "stale" | "repair" | "unsaved" | "budget";

const COLUMNS = `id, vm_id, owner_account_id, owning_bay_id, role, bucket, region, state,
  head_snapshot, head_generation, restored_instance, last_restore_at,
  last_push_at, last_push_bytes, last_push_ms, last_push_error_at, error,
  last_restored_instance, released_instance, restore_failed_instance,
  restore_failed_at, restore_failures, stop_instance, stop_requested_at,
  stop_attempt_at, stop_blocked, discard_requested_at, discard_requested_by,
  push_skipped_since, stored_bytes, pushed_bytes_since_measured,
  save_request_seq, save_done_seq`;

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
    stored_bytes: row.stored_bytes == null ? null : Number(row.stored_bytes),
    pushed_bytes_since_measured:
      row.pushed_bytes_since_measured == null
        ? null
        : Number(row.pushed_bytes_since_measured),
    save_request_seq: Number(row.save_request_seq ?? 0),
    save_done_seq: Number(row.save_done_seq ?? 0),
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

/** A first volume can't be created for this VM (any more): its deletion,
 * or its account's, was decided, or it no longer wants this instance to
 * run. Nothing was written. */
export class CloudVolumeRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CloudVolumeRefusedError";
  }
}

/** The VM's volume for a role, created (with a new random password) if it
 * doesn't exist yet. The creation is serialized with the VM's and its
 * account's deletion (and with starts and stops): under the VM's lock and
 * row lock it is made only while the VM is still meant to run this
 * instance (`instance`), no /home disposition was decided for it, and its
 * account isn't deleted. A deletion committed first means no volume is
 * created (CloudVolumeRefusedError); one committed after finds the volume
 * and shreds or keeps it like any other. */
export async function ensureCloudVolume({
  vm_id,
  owner_account_id,
  owning_bay_id,
  role,
  placement,
  instance,
}: {
  vm_id: string;
  owner_account_id: string;
  owning_bay_id: string;
  role: CloudVolumeRole;
  /** where a NEW volume goes (its region's verified bucket); asked only
   * when the volume doesn't exist yet: an existing volume keeps the bucket
   * recorded on its row */
  placement: () => Promise<CloudVolumePlacement>;
  /** the VM instance restoring it: `<vm id>:g<generation>` */
  instance: string;
}): Promise<CloudVolume> {
  if (!ROLES.includes(role)) throw new Error("invalid cloud volume role");
  const { generation } = requireInstance(instance);
  const existing = await getVmCloudVolume(vm_id, role);
  if (existing) return existing;
  const { bucket, region } = await placement();
  const id = randomUUID();
  const password_encrypted = await encryptSecretStorageValue(
    cloudVolumePasswordAad({ id, role, owning_bay_id }),
    randomBytes(32).toString("base64url"),
  );
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
      scheduledStopLockKey(vm_id),
    ]);
    const { rows } = await client.query(
      `SELECT vm.desired_state, vm.deleted_at, vm.instance_generation,
              vm.metadata->>'cloud_home_on_delete' AS disposition,
              EXISTS (SELECT 1 FROM accounts a
                       WHERE a.account_id = vm.owner_account_id
                         AND a.deleted IS TRUE) AS account_deleted
         FROM compute_vms vm WHERE vm.id=$1 FOR UPDATE OF vm`,
      [vm_id],
    );
    const vm = rows[0];
    const refused = !vm
      ? "the VM no longer exists"
      : vm.deleted_at || vm.desired_state === "deleted" || vm.disposition
        ? "the VM is being deleted"
        : vm.account_deleted
          ? "the VM's account is deleted"
          : vm.desired_state !== "running" ||
              Number(vm.instance_generation) !== generation
            ? "the VM is no longer meant to run this server"
            : undefined;
    if (refused) {
      await client.query("ROLLBACK");
      throw new CloudVolumeRefusedError(
        `not creating its cloud /home: ${refused}`,
      );
    }
    // A concurrent first call keeps whichever row was stored first.
    await client.query(
      `INSERT INTO compute_cloud_volumes
         (id, vm_id, owner_account_id, owning_bay_id, role, bucket, region,
          password_encrypted, state, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'new', NOW(), NOW())
       ON CONFLICT (vm_id, role) DO NOTHING`,
      [
        id,
        vm_id,
        owner_account_id,
        owning_bay_id,
        role,
        bucket,
        region,
        password_encrypted,
      ],
    );
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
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
                       AND vm.deleted_at IS NULL
                       AND vm.desired_state <> 'deleted')
        AND (($4::bigint IS NULL AND head_generation IS NULL)
             OR $4::bigint >= COALESCE(head_generation, -1))`,
    [id, instance, head_snapshot, head_generation, vm_id, generation],
  );
  if (rowCount) return "recorded";
  const { rows } = await getPool().query(
    `SELECT v.state,
            EXISTS (SELECT 1 FROM compute_vms vm
                     WHERE vm.id=$2::uuid AND vm.instance_generation=$3
                       AND vm.deleted_at IS NULL
                       AND vm.desired_state <> 'deleted') AS current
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

const logger = getLogger("server:compute:cloud-home:volumes");

/** Record a confirmed push. It is applied only if the push started from
 * the HEAD the hub last confirmed (base_generation), went forward, and came
 * from the instance that restored the volume.
 *
 * The storage meter: the save's bytes are added to the volume's estimate
 * (and its day) only if no measurement can have counted them: the save's
 * meter writer is still live (registered before the upload and never
 * expired, so no measurement was accepted meanwhile), or the volume's
 * meter_generation is still the one read before the upload (nothing was
 * measured, or changed, since). Otherwise (changed, or unknown) the save is
 * recorded without adding its bytes, and the volume is due for a
 * measurement now: never a false peak, and the next measurement counts what
 * is really stored. The HEAD is recorded either way: the record never
 * depends on the meter's own tables. */
export async function recordCloudVolumePush({
  id,
  instance,
  base_generation,
  head_snapshot,
  head_generation,
  bytes_added,
  duration_ms,
  meter_fence,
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
  /** the save's meter writer (startMeterWriter; undefined if it wasn't
   * registered), and the volume's meter_generation read before the upload
   * (undefined if it couldn't be read) */
  meter_fence: {
    writer: MeterWriter | undefined;
    generation: string | null | undefined;
  };
}): Promise<RecordPushResult> {
  const added = Math.max(0, Math.round(Number(bytes_added) || 0));
  // the record and the storage meter's day (meter.ts) in one transaction:
  // the save's size is bound to the day it committed
  const recorded = await inTransaction(async (client) => {
    // (under the volume's row lock: no measurement is accepted meanwhile)
    const { rows: locked } = await client.query(
      `SELECT COALESCE(meter_generation, 0)::text AS generation
         FROM compute_cloud_volumes WHERE id=$1 FOR UPDATE`,
      [id],
    );
    const counted =
      meter_fence.generation != null &&
      locked[0]?.generation === meter_fence.generation
        ? true
        : await writerStillLive(client, id, meter_fence.writer);
    if (!counted) {
      logger.warn(
        "a save's bytes may already be in a measurement: not added, measured again now",
        { volume_id: id },
      );
    }
    const { rows } = await client.query(
      `UPDATE compute_cloud_volumes
          SET head_snapshot=$4, head_generation=$5, last_push_at=NOW(),
              last_push_bytes=$6, last_push_ms=$7, error=NULL,
              pushed_bytes_since_measured=
                COALESCE(pushed_bytes_since_measured, 0)
                  + CASE WHEN $8::boolean THEN $6::bigint ELSE 0 END,
              measure_next_at=CASE WHEN $8::boolean THEN measure_next_at
                                   ELSE NOW() END,
              meter_generation=COALESCE(meter_generation, 0) + 1,
              push_skipped_since=NULL, updated_at=NOW()
        WHERE id=$1 AND role <> 'base' AND state='ready'
          AND restored_instance=$2
          AND head_generation IS NOT DISTINCT FROM $3::bigint
          AND $5::bigint > COALESCE(head_generation, -1)
        RETURNING ${VOLUME_ESTIMATE_SQL} AS estimate`,
      [
        id,
        instance,
        base_generation,
        head_snapshot,
        head_generation,
        added,
        durationMs(duration_ms),
        counted,
      ],
    );
    if (!rows[0]) return false;
    const after = Number(rows[0].estimate);
    // never fails the save: a failed day write is kept on the volume
    await recordMeterEvent(client, id, {
      before: after - (counted ? added : 0),
      after,
    });
    return true;
  });
  if (recorded) return "recorded";
  return await pushNotRecorded(id, instance);
}

/** Whether the save's meter writer is still live. Any failure reading it
 * (e.g. the meter's table is unavailable) is "no": the save is recorded
 * without its bytes, never refused. */
async function writerStillLive(
  client: { query: (sql: string, params?: any[]) => Promise<any> },
  volume_id: string,
  writer: MeterWriter | undefined,
): Promise<boolean> {
  if (!writer) return false;
  await client.query("SAVEPOINT cloud_home_meter_fence");
  try {
    const { rows } = await client.query(
      `SELECT EXISTS (SELECT 1 FROM compute_cloud_volume_meter_writers
                       WHERE volume_id=$1 AND writer_id=$2
                         AND until > clock_timestamp()) AS live`,
      [volume_id, writer.writer_id],
    );
    await client.query("RELEASE SAVEPOINT cloud_home_meter_fence");
    return rows[0]?.live === true;
  } catch (err) {
    await client.query("ROLLBACK TO SAVEPOINT cloud_home_meter_fence");
    logger.warn("the save's meter writer couldn't be read (bytes not added)", {
      volume_id,
      err: `${err}`.slice(0, 200),
    });
    return false;
  }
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
 * the save succeeded meanwhile, or another instance runs now). In the same
 * transaction: the owner's audit event (`audit`), and the stop that acts on
 * it (`stop_work`) runs now: a queued stop (e.g. a slow retry an hour away)
 * is moved up, or one is queued (behind a stop running now, which may have
 * read the volume before this). */
export async function requestCloudHomeDiscard({
  vm_id,
  instance,
  account_id,
  audit,
  stop_work,
}: {
  vm_id: string;
  instance: string;
  account_id: string;
  audit?: {
    owner_account_id: string;
    project_id: string | null;
    idempotency_key: string;
    state: string;
    details: Record<string, unknown>;
  };
  stop_work?: { idempotency_key: string; payload: object };
}): Promise<boolean> {
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const { rowCount } = await client.query(
      `UPDATE compute_cloud_volumes
          SET discard_requested_at=NOW(), discard_requested_by=$3,
              updated_at=NOW()
        WHERE vm_id=$1 AND role='home' AND stop_instance=$2
          AND stop_blocked IS NOT NULL`,
      [vm_id, instance, account_id],
    );
    if (!rowCount) {
      await client.query("ROLLBACK");
      return false;
    }
    if (audit) {
      await client.query(
        `INSERT INTO compute_resource_events (
           id, resource_kind, resource_id, owner_account_id, project_id,
           actor_account_id, actor_kind, action, idempotency_key, old_state,
           new_state, status, details, created_at)
         VALUES ($1,'vm',$2,$3,$4,$5,'account',$9,$6,$7,$7,'requested',$8,
                 NOW())`,
        [
          randomUUID(),
          vm_id,
          audit.owner_account_id,
          audit.project_id,
          account_id,
          audit.idempotency_key,
          audit.state,
          audit.details,
          "cloud_home_discard_requested",
        ],
      );
    }
    if (stop_work) {
      await client.query(
        `UPDATE compute_resource_work SET not_before=NOW(), updated_at=NOW()
          WHERE resource_id=$1 AND action='stop' AND state='queued'`,
        [vm_id],
      );
      await client.query(
        `INSERT INTO compute_resource_work (id,resource_kind,resource_id,action,idempotency_key,payload,state,attempt,not_before,created_at,updated_at)
         SELECT $1,'vm',$2,'stop',$3,$4,'queued',0,NOW(),NOW(),NOW()
          WHERE NOT EXISTS (
            SELECT 1 FROM compute_resource_work
             WHERE resource_id=$2 AND action='stop' AND state='queued')`,
        [randomUUID(), vm_id, stop_work.idempotency_key, stop_work.payload],
      );
    }
    await client.query("COMMIT");
    return true;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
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

/** The hub's estimate of a volume's size in R2, for the storage cap: the
 * repository size its last retention run measured, plus what confirmed
 * saves added since (as the VM reported them; the next retention run
 * measures it again). */
export function cloudVolumeEstimatedBytes(
  volume: Pick<CloudVolume, "stored_bytes" | "pushed_bytes_since_measured">,
): number {
  return (
    Math.max(0, volume.stored_bytes ?? 0) +
    Math.max(0, volume.pushed_bytes_since_measured ?? 0)
  );
}

/** The owner asks for a save of /home now: the request's number, if the
 * VM's current instance holds its home volume (else undefined). */
export async function requestCloudHomeSave(
  vm_id: string,
  instance: string,
): Promise<number | undefined> {
  const { rows } = await getPool().query(
    `UPDATE compute_cloud_volumes
        SET save_request_seq=COALESCE(save_request_seq, 0) + 1,
            updated_at=NOW()
      WHERE vm_id=$1 AND role='home' AND state='ready'
        AND restored_instance=$2
      RETURNING save_request_seq`,
    [vm_id, instance],
  );
  return rows[0] ? Number(rows[0].save_request_seq) : undefined;
}

/** A save is starting (before it reads /home): the owner's requests it
 * covers (every one made so far: `seq`), and whether one is still
 * waiting (then the save is the owner's: never deferred). */
export async function cloudHomeSaveRequests(
  vm_id: string,
): Promise<{ seq: number; pending: boolean }> {
  const { rows } = await getPool().query(
    `SELECT COALESCE(save_request_seq, 0) AS requested,
            COALESCE(save_done_seq, 0) AS done
       FROM compute_cloud_volumes WHERE vm_id=$1 AND role='home'`,
    [vm_id],
  );
  const requested = Number(rows[0]?.requested ?? 0);
  return { seq: requested, pending: requested > Number(rows[0]?.done ?? 0) };
}

/** A save that covered the owner's requests up to `seq` finished: whether
 * it succeeded (only a later request than the last recorded one counts). */
export async function finishCloudHomeSaveRequests(
  vm_id: string,
  seq: number,
  ok: boolean,
): Promise<void> {
  if (!(seq > 0)) return;
  await getPool().query(
    `UPDATE compute_cloud_volumes
        SET save_done_seq=$2, save_done_ok=$3, updated_at=NOW()
      WHERE vm_id=$1 AND role='home' AND COALESCE(save_done_seq, 0) < $2`,
    [vm_id, seq, ok],
  );
}

/** Whether a hub retention run holds the volume now (retention.ts): the
 * VM's saves wait until it is done (sagebrush-agent #1183 interim rule). */
export async function cloudVolumeRetentionRunning(
  id: string,
): Promise<boolean> {
  const { rows } = await getPool().query(
    `SELECT 1 FROM compute_cloud_volumes
      WHERE id=$1 AND retention_running_until > NOW()`,
    [id],
  );
  return rows.length > 0;
}
