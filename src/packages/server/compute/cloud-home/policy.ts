/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// What the worker does next with a VM's cloud /home volumes (pure; see
// sb-cloud.ts for the commands). Rules agreed with @sagebrush-gpu3 (Dec 15
// 2026), each a guard against losing data:
// - the VM becomes ready only once `home` has been restored; a failed
//   restore leaves it "restore failed", never ready with an empty /home;
// - a volume is pushed only after its own pull exited 0 (tracked per
//   volume): a push from a half-restored tree would drop every file not
//   yet pulled;
// - timer pushes skip while a checkpoint is being written, but never for
//   more than an hour;
// - at stop, the server is deleted only after every read-write volume's
//   push is confirmed; a stale HEAD (someone else pushed) stops and asks
//   the owner; after 30 minutes of failures the owner may choose to delete
//   anyway, never the worker on its own.

import type { CloudVolumeRole } from "./sb-cloud";

export type CloudVolumeState = {
  role: CloudVolumeRole;
  /** this VM instance restored it (pull exited 0, staging renamed) */
  restored: boolean;
  restoreFailed?: string;
  /** HEAD generation the instance has (from its pull or last push) */
  generation?: number;
  lastPushAt?: number;
  /** first time a timer push was skipped since the last push */
  skippingSince?: number;
  /** a push found someone else's HEAD: needs the owner */
  stale?: boolean;
  /** HEAD needs an operator's repair-head (exit 5), or the hub lost its
   * record that this instance restored the volume: needs the owner */
  repairRequired?: boolean;
};

export const PUSH_INTERVAL_MS = 15 * 60_000;
export const MAX_PUSH_SKIP_MS = 60 * 60_000;
/** A running VM whose /home hasn't been saved successfully for this long
 * (two periodic intervals) is flagged: shown to the owner, recorded on the
 * volume and logged at error level. A save deferred for a checkpoint being
 * written is not overdue until MAX_PUSH_SKIP_MS. */
export const SAVE_OVERDUE_MS = 2 * PUSH_INTERVAL_MS;

/** SQL: the home volume `v` of the VM `vm` is overdue for a save ($n:
 * SAVE_OVERDUE_MS, $m: MAX_PUSH_SKIP_MS, as int milliseconds). */
export function saveOverdueSql(overdueParam: string, maxSkipParam: string) {
  return `(vm.state = 'ready' AND vm.desired_state = 'running'
    AND v.state = 'ready'
    AND v.restored_instance = vm.id || ':g' || vm.instance_generation
    AND COALESCE(GREATEST(v.last_push_at, v.last_restore_at), 'epoch')
        < NOW() - (${overdueParam}::int * interval '1 millisecond')
    AND (v.push_skipped_since IS NULL
         OR v.push_skipped_since < NOW() - (${maxSkipParam}::int * interval '1 millisecond')))`;
}
export const STOP_PUSH_BUDGET_MS = 30 * 60_000;
/** Within the budget, a failed final save is retried this soon. */
export const STOP_PUSH_RETRY_MS = 2 * 60_000;
/** After the budget (the owner was told), the save is still retried, this
 * often, until it succeeds or the owner discards the changes. */
export const STOP_PUSH_SLOW_RETRY_MS = 10 * 60_000;

const RESTORE_ORDER: CloudVolumeRole[] = ["home", "ckpt", "base"];

/** The next volume to restore at start (home first), if any. */
export function nextRestore(
  volumes: CloudVolumeState[],
): CloudVolumeRole | undefined {
  for (const role of RESTORE_ORDER) {
    const v = volumes.find((x) => x.role === role);
    if (v && !v.restored && !v.restoreFailed) return role;
  }
  return undefined;
}

/** Kernels and project SSH may use the VM: /home itself is restored. */
export function cloudHomeReady(volumes: CloudVolumeState[]): boolean {
  const home = volumes.find((v) => v.role === "home");
  return !!home?.restored;
}

/** Why the VM is not ready, for its status, or undefined. */
export function cloudHomeBlocker(
  volumes: CloudVolumeState[],
): string | undefined {
  const home = volumes.find((v) => v.role === "home");
  if (!home) return "this VM has no cloud /home volume";
  if (home.restoreFailed)
    return `restoring /home failed: ${home.restoreFailed}`;
  if (!home.restored) return "restoring /home";
  return undefined;
}

/** Whether a timer push of this volume should run now. */
export function timerPushDecision(
  v: CloudVolumeState,
  opts: { now: number; checkpointBeingWritten: boolean },
):
  | { push: true; forced?: boolean }
  | {
      push: false;
      reason:
        | "not-restored"
        | "read-only"
        | "stale"
        | "repair"
        | "not-due"
        | "checkpoint";
    } {
  if (v.role === "base") return { push: false, reason: "read-only" };
  if (!v.restored) return { push: false, reason: "not-restored" };
  if (v.stale) return { push: false, reason: "stale" };
  // (every push would exit 5 again, and racing the hub's repair: hold until
  //  its confirmed repair clears it)
  if (v.repairRequired) return { push: false, reason: "repair" };
  if (v.lastPushAt != null && opts.now - v.lastPushAt < PUSH_INTERVAL_MS) {
    return { push: false, reason: "not-due" };
  }
  if (opts.checkpointBeingWritten) {
    if (
      v.skippingSince != null &&
      opts.now - v.skippingSince >= MAX_PUSH_SKIP_MS
    ) {
      return { push: true, forced: true };
    }
    return { push: false, reason: "checkpoint" };
  }
  return { push: true };
}

export type StopDecision =
  | { action: "push"; roles: CloudVolumeRole[] }
  | { action: "delete" }
  | { action: "wait-owner"; reason: string };

/** At stop: push what needs it, delete only when all is saved. */
export function stopDecision(
  volumes: CloudVolumeState[],
  opts: {
    now: number;
    stopRequestedAt: number;
    /** roles whose final push was confirmed for this stop */
    pushedForStop: Set<CloudVolumeRole>;
    /** the owner chose "Delete anyway (lose changes since ...)" */
    ownerAcceptedLoss?: boolean;
  },
): StopDecision {
  if (opts.ownerAcceptedLoss) return { action: "delete" };
  const stale = volumes.filter((v) => v.stale).map((v) => v.role);
  if (stale.length) {
    return {
      action: "wait-owner",
      reason: `another copy of ${stale.join(", ")} was saved meanwhile; choose which to keep`,
    };
  }
  const repair = volumes.filter((v) => v.repairRequired).map((v) => v.role);
  if (repair.length) {
    return {
      action: "wait-owner",
      reason: `saving ${repair.join(", ")} needs an operator to repair it first; the VM keeps running until it is saved or you discard the changes`,
    };
  }
  const pending = volumes
    .filter(
      (v) => v.role !== "base" && v.restored && !opts.pushedForStop.has(v.role),
    )
    .map((v) => v.role);
  if (!pending.length) return { action: "delete" };
  if (opts.now - opts.stopRequestedAt >= STOP_PUSH_BUDGET_MS) {
    return {
      action: "wait-owner",
      reason: `saving ${pending.join(", ")} keeps failing; the VM keeps running until it is saved or you discard the changes`,
    };
  }
  return { action: "push", roles: pending };
}
