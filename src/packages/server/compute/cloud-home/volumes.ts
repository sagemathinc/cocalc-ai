/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The hub's record of a managed VM's cloud /home volume
// (compute_cloud_volumes), in the database of the bay that owns the VM.
//
// The rules that protect saved data are checked here, on the rows as they are
// at the moment of the write (updateCloudVolumeIf), not only by the worker:
// - one volume per VM, of its whole /home;
// - what a server starts from is decided in one place (volume-start.ts), and
//   again on the locked row before it is recorded;
// - that a push starts is recorded before it runs (startCloudVolumeSave), so a
//   first save whose end the hub never learned isn't taken for none;
// - a save counts only once the hub itself has read its HEAD back from R2;
//   what the VM reports is never enough. confirmCloudVolumeSave is the only
//   way to record one;
// - a save counts only on top of the HEAD the hub confirmed last, and
//   generations never go backwards;
// - only the server (VM instance) whose restore of the volume completed may
//   save it, so a new server can't save an empty or half-restored /home;
// - nothing is recorded for a server the VM has replaced, nor by a worker that
//   lost its work lease.
//
// The owning bay is authoritative: call these only there.

import { randomUUID } from "node:crypto";
import getPool from "@cocalc/database/pool";
import { scheduledStopLockKey } from "../scheduled-stop";
import {
  computeWorkLeaseSql,
  requireFencedResourceUpdate,
} from "../work-lease";
import {
  readCloudVolumeHeadOnHub,
  type HubHead,
  type HubHeadUnknownReason,
  type HubHeadVolume,
} from "./hub-head";
import { sanitizeSbCloudText } from "./sb-cloud";
import { newCloudVolumePassword } from "./volume-keys";
import { requireCloudVolumeRole } from "./volume-role";
import {
  cloudVolumePushStarted,
  decideCloudVolumeStart,
  type CloudVolumePushStart,
  type CloudVolumeStartProblem,
} from "./volume-start";

/** deleting: without a password, its R2 objects being removed */
export type CloudVolumeState = "new" | "ready" | "error" | "deleting";

/** A volume's row, without its password. The columns are described in
 * util/db-schema/compute-cloud-volumes.ts. */
export interface CloudVolume extends HubHeadVolume {
  owner_account_id: string;
  region: string;
  state: CloudVolumeState;
  /** the last save the hub confirmed */
  head_snapshot: string | null;
  head_generation: number | null;
  /** the server that may save it now */
  restored_instance: string | null;
  last_restored_instance: string | null;
  released_instance: string | null;
  last_restore_at: Date | null;
  push_started_at: Date | null;
  restore_failed_instance: string | null;
  restore_failed_at: Date | null;
  restore_failures: number;
  last_push_at: Date | null;
  last_push_bytes: number | null;
  last_push_ms: number | null;
  last_push_error_at: Date | null;
  emptied_at: Date | null;
  pushed_bytes_since_measured: number | null;
  error: string | null;
}

const COLUMNS = `id, vm_id, owner_account_id, owning_bay_id, role, bucket,
  region, key_file, state, head_snapshot, head_generation, restored_instance,
  last_restored_instance, released_instance, last_restore_at, push_started_at,
  restore_failed_instance, restore_failed_at, restore_failures, last_push_at,
  last_push_bytes, last_push_ms, last_push_error_at, emptied_at,
  pushed_bytes_since_measured, error`;

function fromRow(row: any): CloudVolume {
  // (BIGINT columns arrive as strings)
  const int = (value: unknown) => (value == null ? null : Number(value));
  return {
    ...row,
    role: requireCloudVolumeRole(row.role),
    head_generation: int(row.head_generation),
    last_push_bytes: int(row.last_push_bytes),
    last_push_ms: int(row.last_push_ms),
    pushed_bytes_since_measured: int(row.pushed_bytes_since_measured),
    restore_failures: Number(row.restore_failures ?? 0),
  };
}

export async function getVmCloudVolume(
  vm_id: string,
): Promise<CloudVolume | undefined> {
  const { rows } = await getPool().query(
    `SELECT ${COLUMNS} FROM compute_cloud_volumes WHERE vm_id=$1`,
    [vm_id],
  );
  return rows.map(fromRow)[0];
}

/** A VM's server (instance): `<vm id>:g<generation>`. */
export function cloudHomeInstance(vm: {
  id: string;
  instance_generation: number;
}): string {
  return `${vm.id}:g${vm.instance_generation}`;
}

export function parseCloudHomeInstance(instance: string): {
  vm_id: string;
  generation: number;
} {
  const m = /^([0-9a-f-]{36}):g(\d{1,15})$/.exec(instance);
  if (!m) throw new Error("invalid cloud /home VM instance");
  return { vm_id: m[1], generation: Number(m[2]) };
}

// ---- writes

const NOW = Symbol("the database's NOW()");

type Updates = Partial<
  Record<
    Exclude<
      keyof CloudVolume,
      | "id"
      | "vm_id"
      | "owner_account_id"
      | "owning_bay_id"
      | "role"
      | "bucket"
      | "region"
      // (a hint, written by learnCloudVolumeKeyFile alone)
      | "key_file"
    >,
    string | number | null | typeof NOW
  >
>;

interface VmNow {
  /** the VM exists and `instance` is its current server */
  current: boolean;
  /** and it isn't meant to be deleted */
  wanted: boolean;
}

/** Update a volume only if `applies` holds for it, and for its VM, as they are
 * now: both rows are locked while `applies` and `updates` read them. Under a
 * work lease, only while the lease is held (else ComputeWorkLeaseLostError).
 * Like updateComputeVmIf (../db.ts). `instance` is the server the write is
 * about. Returns the volume as written, or as found when it didn't apply. */
async function updateCloudVolumeIf(
  { id, instance }: { id: string; instance: string },
  applies: (volume: CloudVolume, vm: VmNow) => boolean,
  updates: (volume: CloudVolume) => Updates,
): Promise<{
  volume: CloudVolume | undefined;
  vm: VmNow;
  applied: boolean;
}> {
  const { vm_id, generation } = parseCloudHomeInstance(instance);
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    // the VM before the volume, as everywhere (ensureCloudVolume)
    const { rows: vms } = await client.query(
      `SELECT instance_generation, desired_state, deleted_at
         FROM compute_vms WHERE id=$1 FOR SHARE`,
      [vm_id],
    );
    const current =
      !!vms[0] &&
      !vms[0].deleted_at &&
      Number(vms[0].instance_generation) === generation;
    const vm = {
      current,
      wanted: current && vms[0].desired_state !== "deleted",
    };
    const { rows } = await client.query(
      `SELECT ${COLUMNS} FROM compute_cloud_volumes
        WHERE id=$1 AND vm_id=$2 FOR UPDATE`,
      [id, vm_id],
    );
    const found = rows[0] && fromRow(rows[0]);
    if (!found || !applies(found, vm)) {
      await client.query("COMMIT");
      return { volume: found, vm, applied: false };
    }
    const values: unknown[] = [];
    const assignments = Object.entries(updates(found)).map(([key, value]) =>
      value === NOW ? `${key}=NOW()` : `${key}=$${values.push(value) + 1}`,
    );
    const lease = computeWorkLeaseSql(values.length + 2);
    const written = await client.query(
      `${lease.cte} UPDATE compute_cloud_volumes
          SET ${[...assignments, "updated_at=NOW()"].join(", ")}
        WHERE id=$1${lease.clause} RETURNING ${COLUMNS}`,
      [id, ...values, ...lease.values],
    );
    const row = requireFencedResourceUpdate(written.rows[0]);
    await client.query("COMMIT");
    return { volume: fromRow(row), vm, applied: true };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

/** Shown to the owner: never a secret. */
function errorText(error: string, fallback: string): string {
  return sanitizeSbCloudText(`${error ?? ""}`).slice(0, 2000) || fallback;
}

/** No volume may be created for this VM. Nothing was written. */
export class CloudVolumeRefusedError extends Error {
  constructor(reason: string) {
    super(`not creating the VM's cloud /home: ${reason}`);
    this.name = "CloudVolumeRefusedError";
  }
}

/** The VM's volume, created with a new random password if it
 * doesn't exist yet. Serialized with the VM's starts, stops and deletion, and
 * created only while the VM is meant to run `instance` and its account isn't
 * deleted. */
export async function ensureCloudVolume({
  instance,
  placement,
}: {
  /** the server that restores it */
  instance: string;
  /** where a NEW volume goes; asked only when it doesn't exist yet: an
   * existing one keeps the bucket recorded on its row */
  placement: () => Promise<{ bucket: string; region: string }>;
}): Promise<CloudVolume> {
  const { vm_id, generation } = parseCloudHomeInstance(instance);
  const usable = (volume: CloudVolume) => {
    if (volume.state === "deleting") {
      throw new CloudVolumeRefusedError("the earlier one is being deleted");
    }
    return volume;
  };
  const existing = await getVmCloudVolume(vm_id);
  if (existing) return usable(existing);
  // (it may take a while: not while holding locks)
  const { bucket, region } = await placement();
  if (!bucket || !region) throw new Error("a cloud volume needs a bucket");
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
      scheduledStopLockKey(vm_id),
    ]);
    const { rows: vms } = await client.query(
      `SELECT vm.owner_account_id, vm.owning_bay_id, vm.desired_state,
              vm.deleted_at, vm.instance_generation
         FROM compute_vms vm WHERE vm.id=$1 FOR UPDATE`,
      [vm_id],
    );
    const vm = vms[0];
    if (!vm || vm.deleted_at || vm.desired_state === "deleted") {
      throw new CloudVolumeRefusedError("the VM is deleted");
    }
    // Only now: the statement above would show the account as it was before it
    // waited for the lock, which an account's deletion holds
    // (deleteCloudVolumesOfAccount).
    const { rows: deletedAccounts } = await client.query(
      "SELECT 1 FROM accounts WHERE account_id=$1 AND deleted IS TRUE",
      [vm.owner_account_id],
    );
    if (deletedAccounts.length) {
      throw new CloudVolumeRefusedError("the VM's account is deleted");
    }
    if (
      vm.desired_state !== "running" ||
      Number(vm.instance_generation) !== generation
    ) {
      throw new CloudVolumeRefusedError(
        "the VM is no longer meant to run this server",
      );
    }
    // another call may have made it meanwhile
    const { rows } = await client.query(
      `SELECT ${COLUMNS} FROM compute_cloud_volumes
        WHERE vm_id=$1 FOR UPDATE`,
      [vm_id],
    );
    let volume = rows[0];
    if (!volume) {
      const id = randomUUID();
      const role = "home";
      const { owning_bay_id } = vm;
      const values = [
        id,
        vm_id,
        vm.owner_account_id,
        owning_bay_id,
        role,
        bucket,
        region,
        await newCloudVolumePassword({ id, role, owning_bay_id }),
      ];
      const lease = computeWorkLeaseSql(values.length + 1);
      const inserted = await client.query(
        `${lease.cte} INSERT INTO compute_cloud_volumes
           (id, vm_id, owner_account_id, owning_bay_id, role, bucket, region,
            password_encrypted, state, created_at, updated_at)
         SELECT $1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7, $8, 'new',
                NOW(), NOW()
          WHERE TRUE${lease.clause}
         RETURNING ${COLUMNS}`,
        [...values, ...lease.values],
      );
      volume = requireFencedResourceUpdate(inserted.rows[0]);
    }
    await client.query("COMMIT");
    return usable(fromRow(volume));
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

/** The volume's repository was created (`sb-cloud init` succeeded). `r2` is
 * the HEAD the hub read before. False if creating it is no longer right for
 * the volume as it is now, or the VM has moved on. */
export async function recordCloudVolumeInitialized(
  id: string,
  instance: string,
  r2: HubHead,
): Promise<boolean> {
  const { applied } = await updateCloudVolumeIf(
    { id, instance },
    (volume, vm) =>
      vm.wanted && decideCloudVolumeStart(volume, r2).kind === "init",
    () => ({ state: "ready", error: null }),
  );
  return applied;
}

/** A HEAD as sb-cloud reported it on the VM. */
export interface ReportedHead {
  generation?: number;
  snapshot?: string;
}

function sameHead(
  a: ReportedHead,
  b: { generation: number | null; snapshot: string | null },
): boolean {
  return a.generation === b.generation && a.snapshot === b.snapshot;
}

export type RestoreResult =
  | "recorded"
  /** the volume has no repository yet, or isn't this VM's */
  | "not-ready"
  /** the VM has another server now, or is being deleted */
  | "superseded"
  /** the hub couldn't read HEAD in R2: nothing is known yet */
  | "unconfirmed"
  /** the VM didn't restore what R2 has */
  | "head-mismatch"
  | CloudVolumeStartProblem;

/** The restore of the volume on this server is complete: it may save from now
 * on. `r2` is the HEAD the hub read in R2 before the restore; `restored` what
 * the VM restored, as confirmSbCloudRestore says (null: nothing, for a volume
 * never saved). */
export async function recordCloudVolumeRestore({
  id,
  instance,
  r2,
  restored,
}: {
  id: string;
  instance: string;
  r2: HubHead;
  restored: ReportedHead | null;
}): Promise<RestoreResult> {
  const check = (volume: CloudVolume, vm: VmNow): RestoreResult => {
    // (first: an old server's stale HEAD is no reason for an alert)
    if (!vm.wanted) return "superseded";
    const start = decideCloudVolumeStart(volume, r2);
    switch (start.kind) {
      case "unknown":
        return "unconfirmed";
      case "problem":
        return start.problem;
      case "init":
        return "not-ready";
      case "empty":
        if (restored) return "head-mismatch";
        break;
      case "restore":
        if (!restored || !sameHead(restored, start.head)) {
          return "head-mismatch";
        }
    }
    return "recorded";
  };
  const { volume, vm, applied } = await updateCloudVolumeIf(
    { id, instance },
    (v, now) => check(v, now) === "recorded",
    () => ({
      restored_instance: instance,
      last_restored_instance: instance,
      released_instance: null,
      last_restore_at: NOW,
      head_generation: r2.kind === "head" ? r2.generation : null,
      head_snapshot: r2.kind === "head" ? r2.snapshot : null,
      restore_failed_instance: null,
      restore_failed_at: null,
      restore_failures: 0,
      error: null,
    }),
  );
  if (applied) return "recorded";
  return volume ? check(volume, vm) : "not-ready";
}

/** The restore failed on this server. Returns the failures since the last
 * restore that worked, or undefined if the VM has moved on. Not for a restore
 * that couldn't be confirmed yet. */
export async function recordCloudVolumeRestoreFailure(
  id: string,
  instance: string,
  error: string,
): Promise<number | undefined> {
  const { volume, applied } = await updateCloudVolumeIf(
    { id, instance },
    (_volume, vm) => vm.current,
    ({ restore_failures }) => ({
      restore_failed_instance: instance,
      restore_failed_at: NOW,
      restore_failures: restore_failures + 1,
      error: errorText(error, "restoring /home failed"),
    }),
  );
  return applied ? volume!.restore_failures : undefined;
}

/** Whether this server may save the volume: only the one that restored it. */
export function serverMaySaveCloudVolume(
  volume: Pick<CloudVolume, "state" | "restored_instance">,
  instance: string,
): boolean {
  return (
    volume.state === "ready" &&
    !!instance &&
    volume.restored_instance === instance
  );
}

function mayWrite(volume: CloudVolume, vm: VmNow, instance: string): boolean {
  return vm.current && serverMaySaveCloudVolume(volume, instance);
}

export type SaveResult =
  | { kind: "saved"; /** nothing had changed */ unchanged: boolean }
  /** The hub couldn't read HEAD in R2 yet: neither a save nor a failed one,
   * and nothing was recorded. If hubHeadRetryMayHelp allows it, confirm again,
   * or push again, which finds nothing to do and reports the same HEAD. If
   * not, alert. */
  | { kind: "unconfirmed"; reason: HubHeadUnknownReason }
  | {
      kind: "not-saved";
      /**
       * - not-started: startCloudVolumeSave wasn't called before it
       * - no-head: the VM reported none
       * - head-mismatch: R2 has another HEAD than the VM reported
       * - head-moved: it isn't on top of the save the hub confirmed last
       */
      reason:
        | "not-restored"
        | "not-started"
        | "no-head"
        | "head-mismatch"
        | "head-moved";
    };

/** Before every push, also the first: records that one starts. `start` is what
 * sbCloudPushCommand needs to build the push, so none can run before the record
 * is committed; confirmCloudVolumeSave needs `volume` after it. Undefined if this
 * server may not save it (now). */
export async function startCloudVolumeSave(
  id: string,
  instance: string,
): Promise<{ volume: CloudVolume; start: CloudVolumePushStart } | undefined> {
  const { volume, applied } = await updateCloudVolumeIf(
    { id, instance },
    (v, vm) => mayWrite(v, vm, instance),
    () => ({ push_started_at: NOW }),
  );
  return applied && volume
    ? { volume, start: cloudVolumePushStarted(volume) }
    : undefined;
}

/** A push from this server succeeded, as the VM reports it: record it as a
 * save, but only if the hub itself reads the same HEAD in R2. */
export async function confirmCloudVolumeSave(
  /** as startCloudVolumeSave returned it before the push */
  volume: CloudVolume,
  {
    instance,
    reported,
    bytes_added,
    duration_ms,
  }: {
    instance: string;
    reported: ReportedHead | undefined;
    bytes_added: number;
    duration_ms: number;
  },
  readHead: (
    volume: HubHeadVolume,
  ) => Promise<HubHead> = readCloudVolumeHeadOnHub,
): Promise<SaveResult> {
  if (!serverMaySaveCloudVolume(volume, instance)) {
    return { kind: "not-saved", reason: "not-restored" };
  }
  if (!volume.push_started_at) {
    return { kind: "not-saved", reason: "not-started" };
  }
  if (reported?.generation == null || !reported.snapshot) {
    return { kind: "not-saved", reason: "no-head" };
  }
  const r2 = await readHead(volume);
  if (r2.kind === "unknown") return { kind: "unconfirmed", reason: r2.reason };
  if (r2.kind === "none" || !sameHead(reported, r2)) {
    return { kind: "not-saved", reason: "head-mismatch" };
  }
  const base = {
    generation: volume.head_generation,
    snapshot: volume.head_snapshot,
  };
  const unchanged = sameHead(r2, base);
  const onTop = (v: CloudVolume) =>
    // the hub's last save is still the one this push started from
    v.head_generation === base.generation &&
    v.head_snapshot === base.snapshot &&
    (unchanged || base.generation == null || r2.generation > base.generation);
  const written = await updateCloudVolumeIf(
    { id: volume.id, instance },
    (v, vm) => mayWrite(v, vm, instance) && onTop(v),
    (v) => ({
      head_generation: r2.generation,
      head_snapshot: r2.snapshot,
      last_push_at: NOW,
      last_push_bytes: unchanged ? 0 : bytes_added,
      last_push_ms: Math.max(0, Math.round(duration_ms)),
      pushed_bytes_since_measured:
        (v.pushed_bytes_since_measured ?? 0) + (unchanged ? 0 : bytes_added),
      emptied_at: null,
      error: null,
    }),
  );
  if (written.applied) return { kind: "saved", unchanged };
  return {
    kind: "not-saved",
    reason:
      written.volume && mayWrite(written.volume, written.vm, instance)
        ? "head-moved"
        : "not-restored",
  };
}

/** A push from this server failed. Not for one that is only unconfirmed. */
export async function recordCloudVolumeSaveFailure(
  id: string,
  instance: string,
  error: string,
): Promise<boolean> {
  const { applied } = await updateCloudVolumeIf(
    { id, instance },
    (volume, vm) => mayWrite(volume, vm, instance),
    () => ({
      last_push_error_at: NOW,
      error: errorText(error, "saving /home failed"),
    }),
  );
  return applied;
}

/** A push from this server saved an empty folder over the last save (sb-cloud
 * reports `emptied`). Until the next real save, no HEAD newer than the last
 * confirmed one is accepted by a restore. */
export async function recordCloudVolumeEmptied(
  id: string,
  instance: string,
): Promise<boolean> {
  const { applied } = await updateCloudVolumeIf(
    { id, instance },
    (volume, vm) => mayWrite(volume, vm, instance),
    () => ({
      emptied_at: NOW,
      last_push_error_at: NOW,
      error: "/home was empty when it was saved; the last good save is kept",
    }),
  );
  return applied;
}

/** This server's copy is done with: saved by the final push, or lost with the
 * server. No server may save until the next one has restored. Only its own
 * hold is released, never a successor's. Returns whether it had one. */
export async function releaseCloudVolumeInstance(
  instance: string,
): Promise<boolean> {
  const { vm_id } = parseCloudHomeInstance(instance);
  const volume = await getVmCloudVolume(vm_id);
  if (!volume) return false;
  // (also once the VM has another server, or is deleted)
  const { applied } = await updateCloudVolumeIf(
    { id: volume.id, instance },
    (v) => v.restored_instance === instance,
    () => ({ restored_instance: null, released_instance: instance }),
  );
  return applied;
}
