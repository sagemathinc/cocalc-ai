/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { cloudHomeEnabled } from "./cloud-home/enabled";
import type { ComputeVmRow, ComputeVolumeRow } from "./types";

// The v2 rollout intentionally leaves pre-v2 rows and provider resources
// untouched. These predicates are both contract checks and the migration
// boundary: inventory still sees legacy rows so orphan cleanup protects them.
export const COMPUTE_VM_V2_SQL = `
  public_hostname IS NOT NULL
  AND bootstrap_revision IS NOT NULL
  AND funding_mode IN ('site-funded', 'account-prepaid', 'account-postpaid')
`;

export const COMPUTE_VOLUME_V2_SQL = `
  role = 'home'
  AND funding_mode IN ('site-funded', 'account-prepaid', 'account-postpaid')
`;

// metadata key: a stop that is owed. When the run of `instance_generation`
// ended (`at`), from when the VM must be billed as stopped and its instance
// record closed. Written once, as soon as the stop is known, before anything
// that can fail or take long, and removed only when both are done (the
// worker's settleStop), however late and by whichever work comes next.
export const PENDING_STOP_SETTLEMENT = "pending_stop_settlement";

export function owedStop(
  vm: Pick<ComputeVmRow, "metadata">,
): { at: string; instance_generation: number } | undefined {
  return vm.metadata?.[PENDING_STOP_SETTLEMENT];
}

// metadata key: the VM was asked to stop, and nothing confirms yet that it did.
// `since` is when that was first seen, one time for the whole stop, whatever the
// provider answers meanwhile; `overdue` once admins are told. Also begun by a
// delete whose stop fails. Removed only when the provider answers that the
// instance is stopped or gone, by a delete whose stop returned, and by the
// request for a new start. `home`: the stop, or the delete, waits for the last save of
// a cloud /home; as long as that goes on, the time begins again (worker.ts).
export const UNCONFIRMED_STOP = "unconfirmed_stop";

export function unconfirmedStop(
  vm: Pick<ComputeVmRow, "metadata">,
):
  | { since: string; overdue?: boolean; home?: boolean; bucket?: true }
  | undefined {
  return vm.metadata?.[UNCONFIRMED_STOP];
}

// metadata key: the VM is to be deleted, and at the last try its provider refused
// that (or the stop before it), or didn't confirm it. Its owner is told. `since` is
// the first time, and stays over all tries; `retry_at` when the worker tries again.
// Removed by the request for a new start: a delete after that begins anew.
export const UNCONFIRMED_DELETE = "unconfirmed_delete";

export function unconfirmedDelete(
  vm: Pick<ComputeVmRow, "metadata">,
): { since: string; error: string; retry_at?: string } | undefined {
  return vm.metadata?.[UNCONFIRMED_DELETE];
}

/** The worker tries a delete that failed again only from then on. (A person's
 * request to delete the VM doesn't wait for that.) */
export const DELETE_IS_DUE_SQL = `
  COALESCE((metadata#>>'{${UNCONFIRMED_DELETE},retry_at}')::timestamptz <= NOW(), TRUE)
`;

// metadata key: nothing was sent to the provider that can still delete the instance.
// Written together with the request to delete the VM. Taken away before the provider is
// asked, and put back only if exactly that was refused. So it is gone for good once a
// try had no clear answer, or its worker was lost, whatever later tries are answered;
// and a VM whose delete was begun by an earlier version never has it. Nor has one with a
// cloud /home: its delete can't be taken back, since /home is deleted with it at once,
// whoever orders it.
const DELETE_UNSENT = "delete_unsent";

/** What to write to begin a VM's delete. */
export const beginDelete = (vm: ComputeVmRow): Partial<ComputeVmRow> => ({
  desired_state: "deleted",
  state: "deleting",
  metadata: {
    ...vm.metadata,
    // (if it had begun already, nobody knows here what was sent)
    ...(vm.desired_state !== "deleted" && !cloudHomeEnabled(vm)
      ? { [DELETE_UNSENT]: true }
      : {}),
  },
});

/** The VM's metadata without that mark, or with it, and whether it had it. */
export function markDeleteUnsent(
  vm: Pick<ComputeVmRow, "metadata">,
  unsent: boolean,
): { unsent: boolean; metadata: Record<string, any> } {
  const { [DELETE_UNSENT]: before, ...metadata } = vm.metadata ?? {};
  return {
    unsent: before === true,
    metadata: unsent ? { ...metadata, [DELETE_UNSENT]: true } : metadata,
  };
}

/** The last failed try was one of an earlier version, which sends without taking the
 * mark away (it writes the note without `retry_at`). */
export const deleteTriedByEarlierVersion = (
  vm: Pick<ComputeVmRow, "metadata">,
): boolean => !!unconfirmedDelete(vm) && !unconfirmedDelete(vm)!.retry_at;

// metadata key: when the provider's delete of the instance first returned. The VM's
// billing ends there. Written before the cleanup after it (its address, DNS, volume),
// which can fail and be tried again for long; deleted_at is written after that.
export const PROVIDER_DELETED = "provider_deleted_at";

/** When the VM was deleted at the provider, also while its cleanup isn't done. */
export function vmDeletedAt(
  vm: Pick<ComputeVmRow, "metadata" | "deleted_at">,
): Date | undefined {
  const at = vm.metadata?.[PROVIDER_DELETED];
  return vm.deleted_at ?? (at ? new Date(at) : undefined);
}

// metadata key: a person asked for the VM's delete. Without it the VM is deleted
// automatically (it expired, or its funding ended), or nobody knows why.
export const DELETE_REQUESTED = "delete_requested";

// metadata key: CoCalc ordered the delete of a VM or volume that isn't paid for
// (funding/unpaid-delete).
export const UNPAID_DELETE = "unpaid_delete";

/** Whether a VM is deleted at last although its provider doesn't stop it. What it
 * didn't write to its disks is lost then: only if a person asked for the delete,
 * or if no volume is kept. */
export const deletableUnstopped = (
  vm: Pick<ComputeVmRow, "metadata" | "home_volume_id">,
): boolean => vm.metadata?.[DELETE_REQUESTED] === true || !vm.home_volume_id;

/** An automatic delete that goes on only once the VM's stop works. */
export const deleteWaitsForStop = (vm: ComputeVmRow): boolean =>
  vm.desired_state === "deleted" &&
  !vm.deleted_at &&
  !!unconfirmedStop(vm) &&
  !deletableUnstopped(vm);

/** Whether a VM that is to be deleted can be started instead, which ends its delete:
 * the last try failed, and nothing is left that can still delete it. Not a course's VM,
 * whose funding ends with the request to delete it, nor one with a cloud /home, which
 * is deleted by then, nor an expired one. */
export const deleteCanBeCancelled = (vm: ComputeVmRow): boolean =>
  vm.desired_state === "deleted" &&
  !cloudHomeEnabled(vm) &&
  !!unconfirmedDelete(vm) &&
  !deleteTriedByEarlierVersion(vm) &&
  !vmDeletedAt(vm) &&
  vm.metadata?.[DELETE_UNSENT] === true &&
  !vm.metadata?.billing?.course_funding &&
  !(vm.expires_at && vm.expires_at.valueOf() <= Date.now());

// The metadata of a VM that is started: without the notes of a stop, and of a delete,
// before, without the count of the stop's tries, and without what was decided and told
// when it couldn't be paid (it can be now). Written together with the start's intent:
// the next stop, or a delete, has its own time and its own tries, and its own notices.
export const STARTED_VM_METADATA_SQL = `
  (COALESCE(metadata, '{}'::jsonb) - '${UNCONFIRMED_STOP}' - '${UNCONFIRMED_DELETE}'
    - '${DELETE_REQUESTED}' - '${DELETE_UNSENT}' - '${UNPAID_DELETE}')
    #- '{provider_observation,incomplete_stop_attempts}' #- '{billing,enforcement}'
`;

export function isComputeVmV2(
  vm: Partial<ComputeVmRow> | undefined,
): vm is ComputeVmRow {
  return !!(
    vm?.public_hostname &&
    Number.isInteger(vm.bootstrap_revision) &&
    ["site-funded", "account-prepaid", "account-postpaid"].includes(
      `${vm.funding_mode ?? ""}`,
    )
  );
}

export function isComputeVolumeV2(
  volume: Partial<ComputeVolumeRow> | undefined,
): volume is ComputeVolumeRow {
  return !!(
    volume?.role === "home" &&
    ["site-funded", "account-prepaid", "account-postpaid"].includes(
      `${volume.funding_mode ?? ""}`,
    )
  );
}
