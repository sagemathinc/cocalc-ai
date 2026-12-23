/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// What is said about a VM that isn't deleted yet. Everybody who can see the VM reads
// it, not only its owner. The provider's own error is for admins (it stays in the
// VM's metadata, or in vm.error, and in the log).

import { vmHasBootStorage } from "./boot-storage";
import { deleteWaitsForStop, unconfirmedDelete, vmDeletedAt } from "./contract";
import { hasCourseVmFunding } from "./funding/vm-funding";
import type { ComputeVmRow } from "./types";

/** To its owner's account, while the VM isn't deleted; undefined if nothing is. */
function whatIsCharged(vm: ComputeVmRow): string | undefined {
  if (
    hasCourseVmFunding(vm) ||
    vm.funding_mode === "site-funded" ||
    !vm.ready_at ||
    vm.billing_state === "closed"
  )
    return;
  const disk = vmHasBootStorage(vm);
  if (vm.billing_state !== "stopped") {
    // (the billing state can be behind: the stop may be confirmed already)
    return `Its owner is charged for it as running until it stops${disk ? ", and from then on only for its disk, until it is gone" : ""}. The balance can take some time to show the stop.`;
  }
  if (disk) return "Its owner is charged for its disk until it is gone.";
}

// (a refusal is often over at the next try)
export const ASK_SUPPORT_AFTER_MS = 15 * 60_000;

/** Whether the owner is asked to make a support request: some time after the first
 * failed try of a delete that still isn't done. */
export function deleteNeedsSupport(vm: ComputeVmRow): boolean {
  const since = Date.parse(unconfirmedDelete(vm)?.since ?? "");
  return (
    vm.desired_state === "deleted" &&
    !vmDeletedAt(vm) &&
    Date.now() - since >= ASK_SUPPORT_AFTER_MS
  );
}

const askSupport = (vm: ComputeVmRow, charge: string | undefined) =>
  deleteNeedsSupport(vm)
    ? `If it is your VM, please make a support request, so that a person can look into it${charge ? " and refund it" : ""}.`
    : undefined;

/** As long as the provider refuses to delete the VM, or doesn't confirm that it did.
 * Undefined if that isn't so. */
export function deleteFailedText(vm: ComputeVmRow): string | undefined {
  if (
    !unconfirmedDelete(vm) ||
    vm.desired_state !== "deleted" ||
    vmDeletedAt(vm) ||
    deleteWaitsForStop(vm)
  )
    return;
  const charge = whatIsCharged(vm);
  return [
    "The cloud provider has not deleted this VM yet. CoCalc keeps trying.",
    charge,
    askSupport(vm, charge),
  ]
    .filter(Boolean)
    .join(" ");
}

/** While an automatic delete waits for the VM's stop. */
export function deleteWaitsText(vm: ComputeVmRow): string | undefined {
  if (!deleteWaitsForStop(vm)) return;
  const charge = whatIsCharged(vm);
  return [
    "This VM is to be deleted automatically, but the cloud provider has not confirmed that it stopped.",
    charge,
    "If its owner deletes it, that is not waited for much longer, and what it has not written to its home volume yet can be lost.",
    askSupport(vm, charge),
  ]
    .filter(Boolean)
    .join(" ");
}
