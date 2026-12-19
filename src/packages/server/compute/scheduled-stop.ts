import { randomUUID } from "node:crypto";
import getPool from "@cocalc/database/pool";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import { COMPUTE_VM_V2_SQL } from "./contract";
import { stopCleanupPending } from "./db";
import { scheduledStopLockKey } from "./vm-lock";
import type { ComputeVmRow } from "./types";
import { applyPreparedCourseRestart } from "./funding/vm-restart";
import type { PreparedCourseRestart } from "./funding/vm-restart";

export const DEFAULT_STOP_AFTER_MINUTES = 360;

export { scheduledStopLockKey };

export function validateStopAfterMinutes(value: number | null): number | null {
  if (value === null) return null;
  if (!Number.isSafeInteger(value) || value <= 0 || value > 525600) {
    throw new Error(
      "stop_after_minutes must be a whole number from 1 to 525600, or null",
    );
  }
  return value;
}

export function createStopSchedule(
  value: number | null | undefined,
  agent = false,
  now = Date.now(),
) {
  const minutes = validateStopAfterMinutes(
    value === undefined ? DEFAULT_STOP_AFTER_MINUTES : value,
  );
  if (agent && (minutes === null || minutes > DEFAULT_STOP_AFTER_MINUTES)) {
    throw Object.assign(
      new Error("owner approval required to extend or disable scheduled stop"),
      { code: 403 },
    );
  }
  return {
    stop_after_minutes: minutes,
    stop_at: minutes === null ? null : new Date(now + minutes * 60000),
    stop_generation: 1,
  };
}

export function startStopSchedule(
  vm: ComputeVmRow,
  requested: number | null | undefined,
  agent: boolean,
  now = Date.now(),
) {
  const minutes = validateStopAfterMinutes(
    requested === undefined ? (vm.stop_after_minutes ?? null) : requested,
  );
  // Repeated availability requests and provider recovery must not move a clock.
  const reset = requested !== undefined || vm.desired_state !== "running";
  let stopAt = reset
    ? minutes === null
      ? null
      : new Date(now + minutes * 60000)
    : (vm.stop_at ?? null);
  if (agent) {
    if (requested === undefined) stopAt = vm.stop_at ?? null;
    const extendsDeadline =
      vm.stop_at != null &&
      (stopAt === null || stopAt.valueOf() > vm.stop_at.valueOf());
    const extendsChoice =
      vm.stop_after_minutes != null &&
      (minutes === null || minutes > vm.stop_after_minutes);
    if (
      extendsDeadline ||
      extendsChoice ||
      (stopAt != null && stopAt.valueOf() <= now)
    ) {
      throw Object.assign(
        new Error(
          "owner approval required to establish a later scheduled stop deadline",
        ),
        { code: 403 },
      );
    }
  }
  return {
    stop_after_minutes: minutes,
    stop_at: stopAt,
    stop_generation: (vm.stop_generation ?? 0) + (reset ? 1 : 0),
  };
}

/** What a start's quota, funding and rate checks, and a machine change or
 * move, were decided on: the VM's machine, location and rates. */
export function computeVmMachineRevision(vm: ComputeVmRow): string {
  return JSON.stringify([
    vm.provider,
    vm.region,
    vm.zone ?? null,
    vm.machine_type,
    vm.cpu ?? null,
    vm.ram_gb ?? null,
    vm.gpu_type ?? null,
    vm.gpu_count ?? null,
    vm.boot_disk_gb ?? null,
    vm.provider_spec?.platform ?? null,
    vm.desired_pricing_model ?? null,
    vm.funding_mode ?? null,
    `${vm.spot_hourly_price ?? ""}`,
    `${vm.on_demand_hourly_price ?? ""}`,
    `${vm.os_license_hourly_price ?? ""}`,
  ]);
}

/** computeVmMachineRevision, and what a stopped VM's change is applied
 * over: its state and schedule, its instance and the cleanups pending. */
export function stoppedVmChangeRevision(vm: ComputeVmRow): string {
  return JSON.stringify([
    computeVmMachineRevision(vm),
    vm.state,
    vm.desired_state,
    vm.stop_generation ?? 0,
    vm.deleted_at ? new Date(vm.deleted_at).toISOString() : null,
    vm.instance_generation ?? null,
    vm.provider_instance_id ?? null,
    vm.boot_disk_id ?? null,
    vm.metadata?.runtime?.diskIds?.boot ?? null,
    vm.metadata?.old_location_cleanup ?? null,
    vm.metadata?.stop_cleanup_pending ?? null,
  ]);
}

export const STOPPED_VM_CHANGED_MESSAGE =
  "the VM changed while the change was being prepared; try again";

/** Why a VM can't move or change machine yet: its last stop deleted the
 * server but not yet its boot disk (retried by the worker). */
export function stopCleanupPendingError(
  vm: Pick<ComputeVmRow, "metadata">,
): string | undefined {
  const pending = stopCleanupPending(vm);
  return pending
    ? `this VM's last stop is still deleting its boot disk in ${pending.region}; try again in a few minutes`
    : undefined;
}

/** Commit a stopped VM's machine change or move (with its cleanup work, in
 * the same transaction), serialized with starts (requestScheduledVmState)
 * by the same lock: only if the VM is still stopped, meant to stay
 * stopped, and unchanged since `vm` was read and the change decided on.
 * Otherwise nothing is written and it throws: a start that committed
 * meanwhile keeps the VM where it is, never moved under a starting
 * server. */
export async function commitStoppedVmChange(opts: {
  vm: ComputeVmRow;
  updates: Partial<ComputeVmRow>;
  work?: { action: string; idempotency_key: string };
}): Promise<ComputeVmRow> {
  const entries = Object.entries(opts.updates).filter(
    ([, value]) => value !== undefined,
  );
  for (const [key] of entries) {
    if (!/^[a-z_]+$/.test(key)) throw new Error(`invalid VM column '${key}'`);
  }
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
      scheduledStopLockKey(opts.vm.id),
    ]);
    const { rows } = await client.query<ComputeVmRow>(
      "SELECT * FROM compute_vms WHERE id=$1 AND owning_bay_id=$2 FOR UPDATE",
      [opts.vm.id, getConfiguredBayId()],
    );
    const current = rows[0];
    if (!current || current.deleted_at || current.desired_state === "deleted")
      throw new Error("compute VM is deleted or belongs to another bay");
    const cleanup = stopCleanupPendingError(current);
    if (cleanup) throw new Error(cleanup);
    if (stoppedVmChangeRevision(current) !== stoppedVmChangeRevision(opts.vm)) {
      throw Object.assign(new Error(STOPPED_VM_CHANGED_MESSAGE), {
        code: 409,
      });
    }
    const updated = await client.query<ComputeVmRow>(
      `UPDATE compute_vms SET ${entries
        .map(([key], i) => `${key}=$${i + 2}`)
        .join(", ")}, updated_at=NOW()
        WHERE id=$1 AND state='stopped' AND desired_state='stopped'
          AND deleted_at IS NULL
        RETURNING *`,
      [opts.vm.id, ...entries.map(([, value]) => value)],
    );
    if (!updated.rows[0]) {
      throw Object.assign(new Error(STOPPED_VM_CHANGED_MESSAGE), {
        code: 409,
      });
    }
    if (opts.work) {
      await client.query(
        `INSERT INTO compute_resource_work (id,resource_kind,resource_id,action,idempotency_key,payload,state,attempt,created_at,updated_at)
         SELECT $1,'vm',$2,$3,$4,'{}','queued',0,NOW(),NOW()
         WHERE NOT EXISTS (
           SELECT 1 FROM compute_resource_work
           WHERE resource_id=$2 AND action=$3 AND state='queued'
         )`,
        [randomUUID(), opts.vm.id, opts.work.action, opts.work.idempotency_key],
      );
    }
    await client.query("COMMIT");
    return updated.rows[0];
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

/** Serializes the admission of new provider instances in one quota pool
 * (e.g. a Nebius region): a start (requestScheduledVmState) and a create
 * take it around their check and commit, so two can't both take the last
 * slot. */
export interface ComputeQuotaAdmission {
  lock_key: string;
  /** throws if the VM, as locked, can't be admitted; sees every admission
   * committed before it */
  check: (vm: ComputeVmRow) => Promise<void>;
}

/** Called only after account-home routing, ownership, funding and actor checks. */
export async function requestScheduledVmState(opts: {
  vm: ComputeVmRow;
  desired_state: "running" | "stopped";
  stop_after_minutes?: number | null;
  actor_kind: string;
  idempotency_key: string;
  prepared_funding?: PreparedCourseRestart;
  /** for a start of a stopped VM */
  quota_admission?: ComputeQuotaAdmission;
}): Promise<ComputeVmRow> {
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
      scheduledStopLockKey(opts.vm.id),
    ]);
    const { rows } = await client.query<ComputeVmRow>(
      "SELECT * FROM compute_vms WHERE id=$1 AND owning_bay_id=$2 FOR UPDATE",
      [opts.vm.id, getConfiguredBayId()],
    );
    let vm = rows[0];
    if (!vm || vm.deleted_at || vm.desired_state === "deleted")
      throw new Error("compute VM is deleted or belongs to another bay");
    const action = opts.desired_state === "running" ? "start" : "stop";
    const replay = await client.query(
      `SELECT 1 FROM compute_resource_events WHERE resource_id=$1 AND action=$2 AND idempotency_key=$3 AND status='requested' LIMIT 1`,
      [vm.id, action, opts.idempotency_key],
    );
    if (replay.rows.length) {
      await client.query("COMMIT");
      return vm;
    }
    // Do not commit against a policy/state changed while authorization ran.
    if (
      (vm.stop_generation ?? 0) !== (opts.vm.stop_generation ?? 0) ||
      vm.desired_state !== opts.vm.desired_state
    ) {
      throw new Error("VM state or stop schedule changed; retry the request");
    }
    // nor a start against a machine, location or rate changed (a move)
    // since its quota, funding and rate were checked
    if (
      opts.desired_state === "running" &&
      computeVmMachineRevision(vm) !== computeVmMachineRevision(opts.vm)
    ) {
      throw Object.assign(
        new Error(
          "the VM's machine or location changed while the start was being prepared; try again",
        ),
        { code: 409 },
      );
    }
    if (
      opts.desired_state === "running" &&
      vm.desired_state !== "running" &&
      opts.quota_admission
    ) {
      // (after the VM's own locks; a create takes only this one)
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
        opts.quota_admission.lock_key,
      ]);
      await opts.quota_admission.check(vm);
    }
    const schedule =
      opts.desired_state === "running"
        ? startStopSchedule(
            vm,
            opts.stop_after_minutes,
            opts.actor_kind === "agent",
          )
        : {
            stop_at: vm.stop_at ?? null,
            stop_after_minutes: vm.stop_after_minutes ?? null,
            // An explicit stop supersedes pending starts and personal handoffs.
            // Idempotent replay returns above without advancing this twice.
            stop_generation: (vm.stop_generation ?? 0) + 1,
          };
    if (opts.prepared_funding)
      vm = await applyPreparedCourseRestart(client, vm, opts.prepared_funding);
    const nextState =
      opts.desired_state === "running"
        ? vm.desired_state === "running"
          ? vm.state
          : "starting"
        : "stopping";
    // A real start (not a replay, not of a VM already meant to run) of a
    // VM whose deadline hasn't passed forgets why CoCalc ended it
    // (metadata.system_end), in this same statement: a later expiry writes
    // its own.
    const updated = await client.query<ComputeVmRow>(
      `UPDATE compute_vms SET desired_state=$2, state=$3, stop_at=$4,
       stop_after_minutes=$5, stop_generation=$6, error=NULL,
       metadata=CASE WHEN $7::boolean AND (expires_at IS NULL OR expires_at > NOW())
                     THEN COALESCE(metadata,'{}'::jsonb) - 'system_end'
                     ELSE metadata END,
       updated_at=NOW()
       WHERE id=$1 RETURNING *`,
      [
        vm.id,
        opts.desired_state,
        nextState,
        schedule.stop_at,
        schedule.stop_after_minutes,
        schedule.stop_generation,
        opts.desired_state === "running" && vm.desired_state !== "running",
      ],
    );
    await client.query(
      `INSERT INTO compute_resource_events (id,resource_kind,resource_id,owner_account_id,project_id,actor_account_id,actor_kind,action,idempotency_key,old_state,new_state,status,details,created_at)
       VALUES ($1,'vm',$2,$3,$4,$3,$5,$6,$7,$8,$9,'requested',$10,NOW())`,
      [
        randomUUID(),
        vm.id,
        vm.owner_account_id,
        vm.project_id ?? null,
        opts.actor_kind,
        action,
        opts.idempotency_key,
        vm.state,
        updated.rows[0].state,
        schedule,
      ],
    );
    if (opts.desired_state === "running" && vm.desired_state !== "running") {
      // a start supersedes queued stops (each also re-checks the intent and
      // generations under this lock before it acts: stopIntentHolds)
      await client.query(
        `UPDATE compute_resource_work
            SET state='done', error='superseded by a start', updated_at=NOW()
          WHERE resource_id=$1 AND action='stop' AND state='queued'`,
        [vm.id],
      );
    }
    // Intent and reconciliation are durable together. Reconcile reads the live
    // schedule, so an old queued stop cannot stop a newly authorized generation.
    await client.query(
      `INSERT INTO compute_resource_work (id,resource_kind,resource_id,action,idempotency_key,payload,state,attempt,created_at,updated_at)
       VALUES ($1,'vm',$2,'reconcile',$3,'{}','queued',0,NOW(),NOW())`,
      [randomUUID(), vm.id, opts.idempotency_key],
    );
    await client.query("COMMIT");
    return updated.rows[0];
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

/** What stop work was decided for: the VM's stop schedule generation and
 * provider instance generation at that time (stored in the work's payload). */
export interface StopWorkGenerations {
  stop_generation: number;
  instance_generation: number;
}

export function stopWorkGenerations(
  vm: Pick<ComputeVmRow, "stop_generation" | "instance_generation">,
): StopWorkGenerations {
  return {
    stop_generation: vm.stop_generation ?? 0,
    instance_generation: vm.instance_generation ?? 0,
  };
}

/** The generations in a stop work item's payload, if it has them. */
export function stopWorkGenerationsFromPayload(
  payload: Record<string, any> | null | undefined,
): StopWorkGenerations | undefined {
  const stop = payload?.stop_generation;
  const instance = payload?.instance_generation;
  return Number.isSafeInteger(stop) && Number.isSafeInteger(instance)
    ? { stop_generation: stop, instance_generation: instance }
    : undefined;
}

/** Whether a stop decided for `expected` may still act on the VM as it is
 * now: it is still meant to be stopped (or deleted), nothing restarted it
 * (a start bumps stop_generation) and its server is the same one. A
 * scheduled stop also needs its deadline still passed. */
export function stopIntentHolds(
  current:
    | Pick<
        ComputeVmRow,
        | "desired_state"
        | "deleted_at"
        | "stop_generation"
        | "instance_generation"
        | "stop_at"
      >
    | undefined,
  expected: StopWorkGenerations,
  opts: { scheduled?: boolean; now?: number } = {},
): boolean {
  if (!current || current.deleted_at) return false;
  if (
    current.desired_state !== "stopped" &&
    current.desired_state !== "deleted"
  )
    return false;
  if (
    (current.stop_generation ?? 0) !== expected.stop_generation ||
    (current.instance_generation ?? 0) !== expected.instance_generation
  )
    return false;
  if (opts.scheduled) {
    return (
      current.desired_state === "stopped" &&
      !!current.stop_at &&
      new Date(current.stop_at).valueOf() <= (opts.now ?? Date.now())
    );
  }
  return true;
}

/** Re-read the VM under the lock a start takes (requestScheduledVmState),
 * held only for this read: the VM if the stop still holds
 * (stopIntentHolds), else undefined. A start accepted after this returns
 * bumps stop_generation, so the next check sees it. */
export async function lockedStopIntent(
  vm_id: string,
  expected: StopWorkGenerations,
  opts: { scheduled?: boolean } = {},
): Promise<ComputeVmRow | undefined> {
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
      scheduledStopLockKey(vm_id),
    ]);
    const { rows } = await client.query<ComputeVmRow>(
      "SELECT * FROM compute_vms WHERE id=$1 FOR UPDATE",
      [vm_id],
    );
    await client.query("COMMIT");
    return stopIntentHolds(rows[0], expected, opts) ? rows[0] : undefined;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** Bay-local durable sweep, independent of browser, guest activity and work slots. */
export async function enqueueScheduledComputeStops(
  limit = 100,
  vmId?: string,
): Promise<number> {
  const { rows } = await getPool().query<{ id: string }>(
    `WITH due AS (
       SELECT id FROM compute_vms WHERE owning_bay_id=$1
         AND deleted_at IS NULL AND desired_state='running'
         AND stop_at <= NOW() AND ${COMPUTE_VM_V2_SQL}
         AND ($3::uuid IS NULL OR id=$3)
       ORDER BY stop_at LIMIT $2 FOR UPDATE SKIP LOCKED
     ), stopped AS (
       UPDATE compute_vms SET desired_state='stopped', state='stopping',
         error='scheduled stop deadline reached', updated_at=NOW()
       WHERE id IN (SELECT id FROM due) RETURNING *
     ), audit AS (
       INSERT INTO compute_resource_events (id,resource_kind,resource_id,owner_account_id,project_id,actor_kind,action,idempotency_key,new_state,status,details,created_at)
       SELECT gen_random_uuid(),'vm',id,owner_account_id,project_id,'worker',
         'scheduled-stop','scheduled-stop:' || id || ':' || COALESCE(stop_generation,0),
         'stopping','requested',jsonb_build_object('stop_at',stop_at,'stop_generation',stop_generation),NOW()
       FROM stopped RETURNING id
     )
     INSERT INTO compute_resource_work (id,resource_kind,resource_id,action,idempotency_key,payload,state,attempt,created_at,updated_at)
     SELECT gen_random_uuid(),'vm',id,'reconcile',
       'scheduled-stop:' || id || ':' || COALESCE(stop_generation,0),
       '{}','queued',0,NOW(),NOW() FROM stopped RETURNING resource_id AS id`,
    [getConfiguredBayId(), limit, vmId ?? null],
  );
  return rows.length;
}
