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
// - creating a repository is permitted only on the locked row of a volume that was
//   never saved, after the hub itself read in R2 that there is no HEAD
//   (startCloudVolumeInit). That it was created is recorded only for the latest
//   such permit, after another look at R2;
// - that a push starts is recorded before it runs (startCloudVolumeSave), so a
//   first save whose end the hub never learned isn't taken for none. Only the
//   latest push that started, on the server it started on, can be confirmed;
// - the permits for these commands are issued here alone (volume-permits.ts);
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
import getPool, { type PoolClient } from "@cocalc/database/pool";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import {
  assertAccountNotRehoming,
  assertAccountWriteOnHomeBay,
} from "@cocalc/server/accounts/rehome-fence";
import { scheduledStopLockKey } from "../scheduled-stop";
import {
  computeWorkLeaseSql,
  requireFencedResourceUpdate,
} from "../work-lease";
import {
  readCloudVolumeHeadOnHub,
  type HubHead,
  type HubHeadUnknown,
  type HubHeadVolume,
} from "./hub-head";
import { cloudHomeLimits } from "./limits";
import {
  countAdded,
  endUnpaidTime,
  lastGoodSaveAt,
  REMOVAL_HOLDS_TIMER,
  type SaveWaitsFor,
} from "./policy";
import { sanitizeSbCloudText } from "./sb-cloud";
import { newCloudVolumePassword } from "./volume-keys";
import { Permits, type Permit } from "./volume-permits";
import { requireCloudVolumeRole, type CloudVolumeRole } from "./volume-role";
import {
  decideCloudVolumeStart,
  type CloudVolumeStartProblem,
} from "./volume-start";

/** deleting: without a password, its R2 objects being removed */
export type CloudVolumeState = "new" | "ready" | "error" | "deleting";

/** Null in the row: its server was released, but not by a final save. */
export type ReleasedBecause = "saved" | GivenUpBecause;
/** server-lost: its provider doesn't have it any more, and CoCalc didn't delete it */
export type GivenUpBecause = "discarded" | "no-credit" | "server-lost";

/** A server ended without its final save, and its owner hadn't agreed to that. */
export interface LostChanges {
  instance: string;
  because: GivenUpBecause;
  /** that save was tried in this stop */
  tried: boolean;
  /** as it was then */
  last_good_save_at: string | null;
  at: string;
  /** (they may be told long before the owner can be) */
  admins_told?: true;
}

/** See countNotExchanged in restore-grant.ts. */
export interface NotExchanged {
  instance: string;
  /** the first time */
  since: string;
  times: number;
}

/** One try to restore a server: see restore-grant.ts. */
export interface RestoreGrant {
  instance: string;
  /** null: it starts with an empty /home */
  snapshot: string | null;
  number: number;
  /** the VM's when the try began: any stop since has another one */
  stop_generation: number;
  at: string;
}

export interface ServerHold {
  instance: string;
  since: string;
  why: string;
  /** an admin has looked: its /home/user is right */
  keep?: true;
}

/** The sb-cloud that was installed on it. */
export interface ServerBuild {
  instance: string;
  sha256: string;
  /** see buildCanCleanUp */
  cleans_up: boolean;
}

/** A volume's row, without its password. The columns are described in
 * util/db-schema/compute-cloud-volumes.ts. */
export interface CloudVolume extends HubHeadVolume {
  owner_account_id: string;
  region: string;
  state: CloudVolumeState;
  /** the last save the hub confirmed */
  head_snapshot: string | null;
  head_generation: number | null;
  /** when the first one was confirmed */
  first_saved_at: Date | null;
  /** the server that may save it now */
  restored_instance: string | null;
  last_restored_instance: string | null;
  released_instance: string | null;
  released_because: ReleasedBecause | null;
  last_restore_at: Date | null;
  push_started_at: Date | null;
  /** permits to create the repository so far: the number of the latest */
  init_attempt: number;
  /** pushes started so far: the number of the latest */
  push_attempt: number;
  /** the server it started on */
  push_instance: string | null;
  /** the last one that was confirmed as a save */
  push_confirmed_attempt: number | null;
  /** tries in a row, of its saves or of its start, that led to nothing */
  attempts: number;
  /** the server they were made on */
  attempts_instance: string | null;
  /** since when saves fail; null: the last one worked */
  save_failing_since: Date | null;
  save_waits_for: SaveWaitsFor | null;
  /** see nextSaveAt (policy.ts) */
  save_waits_until: Date | null;
  /** when the owner last asked for a save, see saveRequested (policy.ts) */
  save_requested_at: Date | null;
  /** what the files in the save of head_generation need on a disk, if known: see
   * homeBytesOf */
  home_bytes: number | null;
  /** what the storage meter found last */
  stored_bytes: number | null;
  stored_bytes_at: Date | null;
  /** the server whose final save is under way; the next four are about it */
  stop_instance: string | null;
  stop_id: string | null;
  stop_requested_at: Date | null;
  stop_attempt_at: Date | null;
  /** tries of that final save */
  stop_attempts: number;
  stop_paid_until: Date | null;
  /** the owner agreed to lose what isn't saved, knowing of this last good save */
  discard_agreed_at: Date | null;
  discard_agreed_by: string | null;
  discard_shown_save_at: Date | null;
  /** by kind of notice, see notices.ts */
  owner_told: { [kind: string]: { episode: string; at: string } } | null;
  /** those that the owner hasn't been told yet */
  lost_changes: LostChanges[] | null;
  /** time that nobody paid for, see countUnpaidTime (policy.ts) */
  unpaid_day: string | null;
  unpaid_ms: number;
  unpaid_usd: number;
  unpaid_usd_per_hour: number;
  unpaid_instance: string | null;
  unpaid_counted_at: Date | null;
  /** the day (unpaid_day) whose one try beyond the limit was made */
  unpaid_try_day: string | null;
  /** the last removal of a clean-up (retention.ts) */
  retention_removal_began: Date | null;
  retention_removal_ended: Date | null;
  retention_removal_excused: boolean | null;
  /** when it was read: see REMOVAL_HOLDS_TIMER (policy.ts) */
  removal_holds_timer: boolean;
  /** what was installed on a server last, see build-policy.ts */
  sb_cloud_build: ServerBuild | null;
  /** the server that began to start from restore_started_snapshot, or with an
   * empty folder (null): see startCloudVolumeRestore */
  restore_started_instance: string | null;
  restore_started_snapshot: string | null;
  /** see restore-grant.ts for these three */
  restore_number: number;
  restore_grant: RestoreGrant | null;
  no_answer: { instance: string; since: string } | null;
  not_exchanged: NotExchanged | null;
  server_hold: ServerHold | null;
  /** the room for /home on that server's disk */
  disk_room_bytes: number | null;
  restore_failed_instance: string | null;
  restore_failed_at: Date | null;
  restore_failures: number;
  last_push_at: Date | null;
  last_push_bytes: number | null;
  last_push_ms: number | null;
  last_push_error_at: Date | null;
  emptied_at: Date | null;
  pushed_bytes_since_measured: number | null;
  /** what saves added on this UTC day, see addedOnDay (policy.ts) */
  added_day: string | null;
  added_day_bytes: number;
  error: string | null;
}

const COLUMNS = `id, vm_id, owner_account_id, owning_bay_id, role, bucket,
  region, key_file, state, head_snapshot, head_generation, first_saved_at,
  restored_instance,
  last_restored_instance, released_instance, released_because, last_restore_at, push_started_at,
  init_attempt, push_attempt, push_instance, push_confirmed_attempt, attempts, attempts_instance,
  save_failing_since, save_waits_for, save_waits_until, save_requested_at, home_bytes, stored_bytes, stored_bytes_at, stop_instance, stop_id, stop_requested_at,
  stop_attempt_at, stop_attempts, stop_paid_until, discard_agreed_at, discard_agreed_by, discard_shown_save_at,
  owner_told, lost_changes, unpaid_day, unpaid_ms, unpaid_usd, unpaid_usd_per_hour, unpaid_instance, unpaid_counted_at, unpaid_try_day,
  restore_started_instance, restore_started_snapshot, restore_number, restore_grant, no_answer, not_exchanged, server_hold,
  disk_room_bytes,
  restore_failed_instance, restore_failed_at, restore_failures, last_push_at, last_push_bytes,
  last_push_ms, last_push_error_at, emptied_at, pushed_bytes_since_measured,
  added_day, added_day_bytes, sb_cloud_build,
  retention_removal_began, retention_removal_ended, retention_removal_excused,
  ${REMOVAL_HOLDS_TIMER} AS removal_holds_timer, error`;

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
    added_day_bytes: Number(row.added_day_bytes ?? 0),
    init_attempt: Number(row.init_attempt ?? 0),
    push_attempt: Number(row.push_attempt ?? 0),
    push_confirmed_attempt: int(row.push_confirmed_attempt),
    attempts: Number(row.attempts ?? 0),
    stop_attempts: Number(row.stop_attempts ?? 0),
    home_bytes: int(row.home_bytes),
    stored_bytes: int(row.stored_bytes),
    disk_room_bytes: int(row.disk_room_bytes),
    restore_number: Number(row.restore_number ?? 0),
    unpaid_ms: Number(row.unpaid_ms ?? 0),
    unpaid_usd: Number(row.unpaid_usd ?? 0),
    unpaid_usd_per_hour: Number(row.unpaid_usd_per_hour ?? 0),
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

/** Of those of these VMs that have one. */
export async function getVmCloudVolumes(
  vm_ids: string[],
): Promise<CloudVolume[]> {
  if (!vm_ids.length) return [];
  const { rows } = await getPool().query(
    `SELECT ${COLUMNS} FROM compute_cloud_volumes WHERE vm_id = ANY($1::uuid[])`,
    [vm_ids],
  );
  return rows.map(fromRow);
}

/** This bay's volumes by id, except those that are being deleted, each with its VM, or the
 * one it was detached from, also if that is deleted, and its present server (null: deleted). */
export async function listCloudVolumes({
  after,
  limit,
}: {
  after: string | null;
  limit: number;
}): Promise<
  {
    volume: CloudVolume;
    vm: { id: string; name: string } | null;
    instance: string | null;
  }[]
> {
  const { rows } = await getPool().query(
    `SELECT v.*, vm.id AS of_vm_id, vm.name AS vm_name,
            CASE WHEN vm.deleted_at IS NULL AND vm.id=v.vm_id
                 THEN vm.instance_generation END AS vm_generation
       FROM (SELECT ${COLUMNS}, detached_from_vm_id FROM compute_cloud_volumes
              WHERE owning_bay_id=$1 AND state <> 'deleting'
                AND ($2::uuid IS NULL OR id > $2)
              ORDER BY id LIMIT $3) v
       LEFT JOIN compute_vms vm ON vm.id=COALESCE(v.vm_id, v.detached_from_vm_id)
      ORDER BY v.id`,
    [getConfiguredBayId(), after, limit],
  );
  return rows.map(
    ({ of_vm_id, vm_name, vm_generation, detached_from_vm_id: _, ...row }) => ({
      volume: fromRow(row),
      vm: of_vm_id ? { id: of_vm_id, name: vm_name ?? "" } : null,
      instance:
        vm_generation == null
          ? null
          : cloudHomeInstance({
              id: row.vm_id,
              instance_generation: Number(vm_generation),
            }),
    }),
  );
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

// ---- permits

/** What a command for a volume needs to know, for one server. */
export interface PermittedVolume {
  /** the volume's */
  id: string;
  vm_id: string;
  role: CloudVolumeRole;
  bucket: string;
  key_file: string | null;
  instance: string;
}

interface InitStart extends PermittedVolume {
  /** the volume's init_attempt */
  attempt: number;
}

interface PushStart extends PermittedVolume {
  /** the volume's push_attempt */
  attempt: number;
  /** the last save the hub had confirmed when it started */
  head_generation: number | null;
  head_snapshot: string | null;
}

export type CloudVolumeInit = Permit<"init">;
export type CloudVolumePushStart = Permit<"push">;

const inits = new Permits<"init", InitStart>(
  "init",
  "creating a repository wasn't permitted",
);
const pushStarts = new Permits<"push", PushStart>(
  "push",
  "no push was recorded as started",
);

/** For the commands alone (vm-commands.ts): each builds one command, then the
 * permit is used up. */
export const useCloudVolumeInit = (
  init: CloudVolumeInit,
): Readonly<PermittedVolume> => inits.use(init);
export const useCloudVolumePushStart = (
  start: CloudVolumePushStart,
): Readonly<PermittedVolume> => pushStarts.use(start);

function permitted(volume: CloudVolume, instance: string): PermittedVolume {
  const { id, role, bucket, key_file } = volume;
  const { vm_id } = parseCloudHomeInstance(instance);
  return { id, vm_id, role, bucket, key_file, instance };
}

// ---- writes

export const NOW = Symbol("the database's NOW()");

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
    // (an object: a JSONB column)
    string | number | Date | object | null | typeof NOW
  >
>;

/** Kept as it is, once it is known. */
const firstSavedAt = (volume: CloudVolume): Updates =>
  volume.first_saved_at == null ? { first_saved_at: NOW } : {};

interface VmNow {
  /** the VM exists and `instance` is its current server */
  current: boolean;
  /** and it isn't meant to be deleted */
  wanted: boolean;
  /** and it is meant to run */
  runs: boolean;
  stop_generation: number;
}

/** For volumes.ts and final-save.ts alone.
 * Update a volume only if `applies` holds for it, and for its VM, as they are
 * now: both rows are locked while `applies` and `updates` read them. Under a
 * work lease, only while the lease is held (else ComputeWorkLeaseLostError).
 * Like updateComputeVmIf (../db.ts). `instance` is the server the write is
 * about. Returns the volume as written, or as found when it didn't apply. */
export async function updateCloudVolumeIf(
  {
    id,
    instance,
    writes_vm,
  }: {
    id: string;
    instance: string;
    /** `also` writes the VM's row too. That is locked for it from the beginning: two that
     * only share it would wait for each other */
    writes_vm?: true;
  },
  applies: (volume: CloudVolume, vm: VmNow) => boolean,
  updates: (volume: CloudVolume) => Updates,
  /** what else belongs to this change: both are written, or neither */
  also?: (volume: CloudVolume, db: PoolClient) => Promise<unknown>,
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
      `SELECT instance_generation, desired_state, deleted_at, stop_generation
         FROM compute_vms WHERE id=$1 ${writes_vm ? "FOR NO KEY UPDATE" : "FOR SHARE"}`,
      [vm_id],
    );
    const current =
      !!vms[0] &&
      !vms[0].deleted_at &&
      Number(vms[0].instance_generation) === generation;
    const vm = {
      current,
      wanted: current && vms[0].desired_state !== "deleted",
      runs: current && vms[0].desired_state === "running",
      stop_generation: Number(vms[0]?.stop_generation ?? 0),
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
    const volume = fromRow(requireFencedResourceUpdate(written.rows[0]));
    await also?.(volume, client);
    await client.query("COMMIT");
    return { volume, vm, applied: true };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

/** What a server has is saved. */
const ALL_WELL = {
  attempts: 0,
  save_failing_since: null,
  save_waits_for: null,
  error: null,
} as const;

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
 * doesn't exist yet. Serialized with the deletion of the VM's account and with the
 * VM's starts, stops and deletion, and created only while the VM is meant to run
 * `instance` and its account isn't deleted.
 * Only on the account's home bay: elsewhere this bay's database doesn't say
 * whether the account is deleted, nor how many volumes it has. */
export async function ensureCloudVolume({
  instance,
  placement,
  limits = cloudHomeLimits,
}: {
  /** the server that restores it */
  instance: string;
  /** where a NEW volume goes; asked only when it doesn't exist yet: an
   * existing one keeps the bucket recorded on its row */
  placement: () => Promise<{ bucket: string; region: string }>;
  /** another one only in tests */
  limits?: typeof cloudHomeLimits;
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
  const { rows: owners } = await getPool().query(
    "SELECT owner_account_id FROM compute_vms WHERE id=$1",
    [vm_id],
  );
  const owner = owners[0]?.owner_account_id;
  if (!owner) throw new CloudVolumeRefusedError("the VM is deleted");
  // (it may take a while: not while holding locks)
  const { bucket, region } = await placement();
  if (!bucket || !region) throw new Error("a cloud volume needs a bucket");
  // (if nobody can tell, the reasons below come first)
  const allowed = await limits(owner).catch((err: Error) => err);
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    // The account's fence comes before any lock on a VM or a volume, as in all that
    // changes an account. Its deletion holds it until it is committed, so either
    // the deletion sees this volume, or this sees the deletion.
    const fenced = {
      db: client,
      account_id: owner,
      action: "create a cloud /home",
    };
    await assertAccountNotRehoming(fenced);
    const { rows: accounts } = await client.query(
      "SELECT deleted FROM accounts WHERE account_id=$1",
      [owner],
    );
    if (!accounts[0]) {
      throw new CloudVolumeRefusedError("the VM's account isn't known here");
    }
    if (accounts[0].deleted) {
      throw new CloudVolumeRefusedError("the VM's account is deleted");
    }
    await assertAccountWriteOnHomeBay(fenced);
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
    if (vm.owner_account_id !== owner) {
      throw new CloudVolumeRefusedError("the VM has another owner now");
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
      // (the account's fence is held, so no other volume of theirs is made meanwhile)
      if (allowed instanceof Error) throw allowed;
      const { max_volumes } = allowed;
      const { rows: counted } = await client.query(
        `SELECT COUNT(*)::int AS volumes FROM compute_cloud_volumes
          WHERE owner_account_id=$1 AND state <> 'deleting'`,
        [owner],
      );
      if (counted[0].volumes >= max_volumes) {
        throw new CloudVolumeRefusedError(
          `the membership of the VM's owner allows ${max_volumes} cloud drives, and they have ${counted[0].volumes}. Delete a VM that isn't needed any more, with its /home`,
        );
      }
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

/** Reads a volume's HEAD in R2 on the hub itself. Another one only in tests. */
type ReadHead = (volume: HubHeadVolume) => Promise<HubHead>;

async function volumeOfServer(
  id: string,
  instance: string,
): Promise<CloudVolume | undefined> {
  const volume = await getVmCloudVolume(parseCloudHomeInstance(instance).vm_id);
  return volume?.id === id ? volume : undefined;
}

/** Nothing was permitted or recorded, because:
 * - superseded: the VM has another server now, is being deleted, or doesn't have
 *   this volume. Nothing more to do for this server
 * - problem: the volume is new, but R2 or its own row says otherwise. Alert
 * - decide-again: the volume isn't new any more, or another init was permitted
 *   since. Decide again what the server starts from (decideCloudVolumeStart) */
export type CloudVolumeNotInitialized =
  | { kind: "superseded" }
  | { kind: "problem"; problem: CloudVolumeStartProblem }
  | { kind: "decide-again" };

/** What there is against creating the volume's repository for this server, or
 * against recording that this `attempt` did. As far as known without R2, if
 * `r2` is left out. */
function againstInit(
  { volume, vm }: { volume: CloudVolume | undefined; vm: VmNow },
  { r2, attempt }: { r2?: HubHead; attempt?: number },
): HubHeadUnknown | CloudVolumeNotInitialized | undefined {
  // (first: what an old server finds is no reason for an alert)
  if (!volume || !vm.wanted) return { kind: "superseded" };
  if (
    volume.state !== "new" ||
    (attempt !== undefined && volume.init_attempt !== attempt)
  ) {
    return { kind: "decide-again" };
  }
  if (!r2) return;
  const start = decideCloudVolumeStart(volume, r2);
  switch (start.kind) {
    case "init":
      return;
    case "unknown":
    case "problem":
      return start;
    default:
      return { kind: "decide-again" };
  }
}

/** The volume and the server's VM as they are now; nothing is written. */
export const lookAtCloudVolume = (server: { id: string; instance: string }) =>
  updateCloudVolumeIf(
    server,
    () => false,
    () => ({}),
  );

/** Permits this server to create the volume's repository, once: the hub reads in
 * R2 that there is no HEAD, and then the locked row must still say that the volume
 * is new and was never saved. The permit is numbered on that row.
 * If the hub dies before recordCloudVolumeInitialized, or `sb-cloud init` fails,
 * this may simply be called again: init leaves an existing repository alone. */
export async function startCloudVolumeInit(
  id: string,
  instance: string,
  readHead: ReadHead = readCloudVolumeHeadOnHub,
): Promise<
  | { kind: "permitted"; init: CloudVolumeInit }
  | HubHeadUnknown
  | CloudVolumeNotInitialized
> {
  const server = { id, instance };
  const found = await lookAtCloudVolume(server);
  // (then R2 isn't worth asking)
  const against = againstInit(found, {});
  if (against) return against;
  const r2 = await readHead(found.volume!);
  const { volume, vm, applied } = await updateCloudVolumeIf(
    server,
    (volume, vm) => !againstInit({ volume, vm }, { r2 }),
    ({ init_attempt }) => ({ init_attempt: init_attempt + 1 }),
  );
  if (!applied || !volume) return againstInit({ volume, vm }, { r2 })!;
  // (committed by now)
  return {
    kind: "permitted",
    init: inits.issue({
      ...permitted(volume, instance),
      attempt: volume.init_attempt,
    }),
  };
}

/** `sb-cloud init` succeeded, with the command built from `init`: the hub reads in
 * R2 once more that there is no HEAD, and records that the repository exists. Not if
 * another init was permitted since, creating it is no longer right for the volume as
 * it is now, or the VM has moved on. May be repeated with the same `init` if HEAD
 * couldn't be read. Throws if no command was built from it. */
export async function recordCloudVolumeInitialized(
  init: CloudVolumeInit,
  readHead: ReadHead = readCloudVolumeHeadOnHub,
): Promise<{ kind: "recorded" } | HubHeadUnknown | CloudVolumeNotInitialized> {
  const created = inits.afterUse(init);
  if (!created) {
    throw new Error("cloud volume: no command was built from this init");
  }
  const { attempt } = created;
  const found = await lookAtCloudVolume(created);
  const against = againstInit(found, { attempt });
  if (against) return against;
  const r2 = await readHead(found.volume!);
  const { volume, vm, applied } = await updateCloudVolumeIf(
    created,
    (volume, vm) => !againstInit({ volume, vm }, { r2, attempt }),
    () => ({ state: "ready", error: null }),
  );
  return applied
    ? { kind: "recorded" }
    : againstInit({ volume, vm }, { r2, attempt })!;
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
  | { kind: "recorded" }
  | HubHeadUnknown
  | {
      kind: "not-recorded";
      /**
       * - not-ready: the volume has no repository yet, or isn't this VM's
       * - superseded: the VM has another server now, or is being deleted
       * - head-mismatch: what R2 has isn't what the VM restored, or started
       *   without
       */
      reason:
        | "not-ready"
        | "superseded"
        | "head-mismatch"
        | CloudVolumeStartProblem;
    };

const notRecorded = (
  reason: Extract<RestoreResult, { kind: "not-recorded" }>["reason"],
): RestoreResult => ({ kind: "not-recorded", reason });

/** The server says that it has /home, for this very try: it may save from now on. The
 * hub reads in R2 that HEAD is still what it started from, or that there is none. What
 * the row says counts, not what the server says: the try must be the one that was
 * granted. With `stopping`, only so that its last save can be made. */
export async function recordCloudVolumeStart(
  id: string,
  grant: RestoreGrant,
  readHead: ReadHead = readCloudVolumeHeadOnHub,
  { stopping = false }: { stopping?: boolean } = {},
): Promise<RestoreResult> {
  const { instance, snapshot } = grant;
  const found = await volumeOfServer(id, instance);
  if (!found) return notRecorded("not-ready");
  const r2 = await readHead(found);
  const check = (volume: CloudVolume, vm: VmNow): RestoreResult => {
    // (first: an old server's stale HEAD is no reason for an alert)
    if (
      volume.restore_grant?.number !== grant.number ||
      volume.restore_grant.instance !== instance ||
      !(stopping
        ? vm.current
        : vm.runs && vm.stop_generation === grant.stop_generation)
    ) {
      return notRecorded("superseded");
    }
    const start = decideCloudVolumeStart(volume, r2);
    switch (start.kind) {
      case "unknown":
        return start;
      case "problem":
        return notRecorded(start.problem);
      case "init":
        return notRecorded("not-ready");
    }
    const from = start.kind === "restore" ? start.head.snapshot : null;
    return from === snapshot &&
      volume.restore_started_instance === instance &&
      volume.restore_started_snapshot === snapshot
      ? { kind: "recorded" }
      : notRecorded("head-mismatch");
  };
  const { volume, vm, applied } = await updateCloudVolumeIf(
    { id, instance },
    (v, now) => check(v, now).kind === "recorded",
    (v) => ({
      ...(r2.kind === "head" ? firstSavedAt(v) : {}),
      ...HAS_HOME(instance),
      head_generation: r2.kind === "head" ? r2.generation : null,
      head_snapshot: r2.kind === "head" ? r2.snapshot : null,
      home_bytes: r2.kind === "head" ? homeBytesOf(v, r2) : null,
    }),
  );
  if (applied) return { kind: "recorded" };
  return volume ? check(volume, vm) : notRecorded("not-ready");
}

/** This server has /home from now on. */
export const HAS_HOME = (instance: string): Updates => ({
  restored_instance: instance,
  last_restored_instance: instance,
  released_instance: null,
  released_because: null,
  last_restore_at: NOW,
  restore_grant: null,
  no_answer: null,
  not_exchanged: null,
  restore_failed_instance: null,
  restore_failed_at: null,
  restore_failures: 0,
  // (this server doesn't owe what was asked of an earlier one)
  save_requested_at: null,
  ...ALL_WELL,
});

/** What the files in the save `head` need on a disk: known only of the one that the hub
 * confirmed last. A newer one can have another size. */
export function homeBytesOf(
  volume: Pick<CloudVolume, "head_generation" | "head_snapshot" | "home_bytes">,
  head: { generation: number; snapshot: string },
): number | null {
  return volume.head_generation === head.generation &&
    volume.head_snapshot === head.snapshot
    ? volume.home_bytes
    : null;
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
  | { kind: "saved" }
  /** Neither a save nor a failed one. If hubHeadRetryMayHelp allows it, confirm
   * again with the same start. If that is gone (the hub was restarted), start
   * another push: it saves what changed since, or says that nothing did, and
   * confirming that one records both. If it doesn't, alert. */
  | HubHeadUnknown
  | {
      kind: "not-saved";
      /**
       * - not-started: `start` isn't from startCloudVolumeSave, no push was built
       *   from it, or another push started since
       * - no-head: the VM reported none
       * - head-mismatch: R2 has another HEAD than the VM reported
       * - head-moved: it isn't newer than the save the hub had confirmed when the
       *   push started, and the push doesn't say that nothing changed since that very
       *   save; or another one was confirmed since
       */
      reason:
        | "not-restored"
        | "not-started"
        | "no-head"
        | "head-mismatch"
        | "head-moved";
    };

/** Before every push, also the first and a repeated one: records that one starts,
 * from this server, and gives it a number. The result is the only thing that
 * sbCloudPushCommand builds a push from (one), and confirmCloudVolumeSave confirms
 * it with. Undefined if this server may not save the volume (now), or if `timed` and a
 * clean-up removes something: that is decided on the locked row, as beginRemoval
 * (retention.ts) decides that no save is under way, so only one of the two begins.
 * It doesn't stop an earlier push that still runs: that is up to the caller. */
export async function startCloudVolumeSave(
  id: string,
  instance: string,
  timed = false,
): Promise<CloudVolumePushStart | undefined> {
  const { volume, applied } = await updateCloudVolumeIf(
    { id, instance },
    (v, vm) => mayWrite(v, vm, instance) && !(timed && v.removal_holds_timer),
    ({ push_attempt }) => ({
      push_started_at: NOW,
      push_attempt: push_attempt + 1,
      push_instance: instance,
      // (it saves what is there now, which is all that was asked for)
      save_requested_at: null,
    }),
  );
  // (committed by now)
  return applied && volume
    ? pushStarts.issue({
        ...permitted(volume, instance),
        attempt: volume.push_attempt,
        head_generation: volume.head_generation,
        head_snapshot: volume.head_snapshot,
      })
    : undefined;
}

const added = (v: CloudVolume, bytes: number) => ({
  pushed_bytes_since_measured: (v.pushed_bytes_since_measured ?? 0) + bytes,
  ...countAdded(v, bytes, Date.now()),
});

/** What a push has stored, though it couldn't be confirmed as a save: it costs storage
 * all the same. Only if it isn't confirmed again with the same start. */
export async function countUnconfirmedPush(
  id: string,
  instance: string,
  bytes_added: number,
): Promise<void> {
  if (!bytes_added) return;
  await updateCloudVolumeIf(
    { id, instance },
    (v, vm) => mayWrite(v, vm, instance),
    (v) => ({
      ...added(v, bytes_added),
    }),
  );
}

/** The push built from `start` succeeded, as the VM reports it: record it as a
 * save, but only if the hub itself reads the same HEAD in R2. May be repeated with
 * the same `start`: it is recorded once. */
export async function confirmCloudVolumeSave(
  start: CloudVolumePushStart,
  {
    reported,
    unchanged = false,
    bytes_added,
    home_bytes = null,
    duration_ms,
    by_owner = false,
  }: {
    reported: ReportedHead | undefined;
    /** the push says that the folder is what `reported` has, so it saved nothing */
    unchanged?: boolean;
    bytes_added: number;
    /** what the files take on the disk, if it could be measured */
    home_bytes?: number | null;
    duration_ms: number;
    /** the owner asked for it */
    by_owner?: boolean;
  },
  readHead: ReadHead = readCloudVolumeHeadOnHub,
): Promise<SaveResult> {
  const notSaved = (
    reason: Extract<SaveResult, { kind: "not-saved" }>["reason"],
  ): SaveResult => ({ kind: "not-saved", reason });
  const push = pushStarts.afterUse(start);
  if (!push) return notSaved("not-started");
  const { id, instance } = push;
  const isLatest = (v: CloudVolume) =>
    v.push_attempt === push.attempt && v.push_instance === instance;
  const found = await volumeOfServer(id, instance);
  if (!found || !serverMaySaveCloudVolume(found, instance)) {
    return notSaved("not-restored");
  }
  if (!isLatest(found)) return notSaved("not-started");
  if (reported?.generation == null || !reported.snapshot) {
    return notSaved("no-head");
  }
  const r2 = await readHead(found);
  if (r2.kind === "unknown") return r2;
  if (r2.kind === "none" || !sameHead(reported, r2)) {
    return notSaved("head-mismatch");
  }
  // A push that saves something makes a new generation. Only one that found nothing
  // to save may name the last save again, or a newer one that the hub couldn't
  // confirm at the time.
  const isNewer =
    push.head_generation == null || r2.generation > push.head_generation;
  const isLastSave = sameHead(r2, {
    generation: push.head_generation,
    snapshot: push.head_snapshot,
  });
  if (!isNewer && !(unchanged && isLastSave)) return notSaved("head-moved");
  // (an empty folder was saved since: HEAD may be that one)
  const mayBeEmpty = (v: CloudVolume) => unchanged && v.emptied_at !== null;
  const stored = unchanged ? 0 : bytes_added;
  const written = await updateCloudVolumeIf(
    { id, instance },
    (v, vm) =>
      mayWrite(v, vm, instance) &&
      isLatest(v) &&
      // (one that saved nothing leaves the rest of the row as it was)
      v.push_confirmed_attempt !== push.attempt &&
      !mayBeEmpty(v) &&
      // the hub's last save is still the one this push started from
      v.head_generation === push.head_generation &&
      v.head_snapshot === push.head_snapshot,
    (v) => ({
      ...firstSavedAt(v),
      push_confirmed_attempt: push.attempt,
      head_generation: r2.generation,
      head_snapshot: r2.snapshot,
      last_push_at: NOW,
      last_push_bytes: stored,
      last_push_ms: Math.max(0, Math.round(duration_ms)),
      ...added(v, stored),
      // (known already, if it is the same save)
      home_bytes: homeBytesOf(v, r2) ?? home_bytes,
      emptied_at: null,
      // (a later stop or start has its whole time to wait for this server)
      no_answer: null,
      // (the owner agreed to go back to the save before this one)
      discard_agreed_at: null,
      discard_agreed_by: null,
      discard_shown_save_at: null,
      // Whoever repaired what a paid stop waits for doesn't go on paying until its next
      // try would be due. (Unpaid it is due every 2 minutes, and null would give more
      // unpaid time.)
      ...(by_owner &&
      v.stop_instance === instance &&
      !(v.unpaid_instance === instance && v.unpaid_counted_at)
        ? { stop_attempt_at: null }
        : {}),
      ...ALL_WELL,
    }),
  );
  const { volume, vm, applied } = written;
  if (applied) return { kind: "saved" };
  if (!volume || !mayWrite(volume, vm, instance)) {
    return notSaved("not-restored");
  }
  if (!isLatest(volume)) return notSaved("not-started");
  if (mayBeEmpty(volume)) return notSaved("head-moved");
  // this very push was recorded before, and the caller didn't learn it
  return sameHead(r2, {
    generation: volume.head_generation,
    snapshot: volume.head_snapshot,
  })
    ? { kind: "saved" }
    : notSaved("head-moved");
}

/** A push was refused because the volume had changed since it began (exit 3). Whether that
 * was another save. If not, only how the storage is laid out has changed, and the next push
 * is like any other. */
export async function otherSaveSince(
  start: CloudVolumePushStart,
  volume: CloudVolume,
  readHead: ReadHead = readCloudVolumeHeadOnHub,
): Promise<"yes" | "no" | "unknown"> {
  const push = pushStarts.afterUse(start);
  const r2 = await readHead(volume);
  if (!push || r2.kind === "unknown") return "unknown";
  if (r2.kind === "none") return "yes";
  return sameHead(r2, {
    generation: push.head_generation,
    snapshot: push.head_snapshot,
  })
    ? "no"
    : "yes";
}

/** One more try on this server that led to nothing. */
const oneMore = (volume: CloudVolume, instance: string) => ({
  attempts: volume.attempts_instance === instance ? volume.attempts + 1 : 1,
  attempts_instance: instance,
});

/** Counts a try whose result the hub couldn't learn: neither a failure nor a
 * success. Returns how many there were in a row, or undefined if the VM has moved
 * on. */
export async function countCloudVolumeAttempt(
  id: string,
  instance: string,
): Promise<number | undefined> {
  const { volume, applied } = await updateCloudVolumeIf(
    { id, instance },
    (_volume, vm) => vm.current,
    (v) => oneMore(v, instance),
  );
  return applied ? volume!.attempts : undefined;
}

/** A push from this server failed. Not for one that is only unconfirmed. `counted`:
 * countCloudVolumeAttempt has counted this try already. `asked`: the owner's request
 * (save_requested_at) when this try began. It is over also if no push could start; a
 * later one isn't. */
export async function recordCloudVolumeSaveFailure(
  id: string,
  instance: string,
  error: string,
  waits_for: SaveWaitsFor | null = null,
  counted = false,
  asked: Date | null = null,
  waits_until: Date | null = null,
): Promise<boolean> {
  const { applied } = await updateCloudVolumeIf(
    { id, instance },
    (volume, vm) => mayWrite(volume, vm, instance),
    (v) => ({
      last_push_error_at: NOW,
      ...(v.save_failing_since ? {} : { save_failing_since: NOW }),
      ...(counted ? {} : oneMore(v, instance)),
      save_waits_for: waits_for,
      save_waits_until: waits_until,
      ...(asked && v.save_requested_at?.valueOf() === asked.valueOf()
        ? { save_requested_at: null }
        : {}),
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
  bytes_added = 0,
): Promise<boolean> {
  const { applied } = await updateCloudVolumeIf(
    { id, instance },
    (volume, vm) => mayWrite(volume, vm, instance),
    (v) => ({
      // (together: it is never counted without being known, nor the other way round)
      ...added(v, bytes_added),
      emptied_at: NOW,
      last_push_error_at: NOW,
      ...(v.save_failing_since ? {} : { save_failing_since: NOW }),
      ...oneMore(v, instance),
      save_waits_for: "operator",
      error: "/home was empty when it was saved; the last good save is kept",
    }),
  );
  return applied;
}

/** What the owner has to be told of this release. The next start clears `released_*`, and
 * nobody may have been reached until then. */
function lostChanges(
  v: CloudVolume,
  instance: string,
  because: ReleasedBecause | null,
): Updates {
  if (because === null || because === "saved") return {};
  if (because === "discarded" && v.discard_agreed_by === v.owner_account_id)
    return {};
  const lost: LostChanges = {
    instance,
    because,
    tried: v.stop_instance === instance && v.stop_attempts > 0,
    last_good_save_at: lastGoodSaveAt(v)?.toISOString() ?? null,
    at: new Date().toISOString(),
  };
  return { lost_changes: JSON.stringify([...(v.lost_changes ?? []), lost]) };
}

/** What is written once this server's copy is done with. */
export const release = (
  v: CloudVolume,
  instance: string,
  because: ReleasedBecause | null,
): Updates => ({
  restored_instance: null,
  released_instance: instance,
  released_because: because,
  ...lostChanges(v, instance, because),
  ...endUnpaidTime(v, instance, Date.now()),
});

/** This server's copy is done with: saved by the final push, or lost with the
 * server. No server may save until the next one has restored. Only its own
 * hold is released, never a successor's. Returns whether it had one. */
export async function releaseCloudVolumeInstance(
  instance: string,
  because: ReleasedBecause | null = null,
  applies: (volume: CloudVolume) => boolean = () => true,
  also?: Parameters<typeof updateCloudVolumeIf>[3],
): Promise<boolean> {
  const { vm_id } = parseCloudHomeInstance(instance);
  const volume = await getVmCloudVolume(vm_id);
  if (!volume) return false;
  // (also once the VM has another server, or is deleted)
  const { applied } = await updateCloudVolumeIf(
    { id: volume.id, instance },
    (v) => v.restored_instance === instance && applies(v),
    (v) => release(v, instance, because),
    also,
  );
  return applied;
}
