/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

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
  if (vm.billing_state !== "stopped") {
    return "You are charged for it as running until it stops, and then for its disk until it is gone.";
  }
  if (vmHasBootStorage(vm)) {
    return "You are charged for its disk until it is gone.";
  }
}

/** What the owner of a VM reads as long as the provider refuses to delete it, or
 * doesn't confirm that it did. Undefined if that isn't so. */
export function deleteFailedText(vm: ComputeVmRow): string | undefined {
  const noted = unconfirmedDelete(vm);
  if (
    !noted ||
    vm.desired_state !== "deleted" ||
    vmDeletedAt(vm) ||
    deleteWaitsForStop(vm)
  )
    return;
  const charge = whatIsCharged(vm);
  return [
    "The cloud provider has not deleted this VM yet. CoCalc keeps trying.",
    charge,
    `Please make a support request, so that a person can look into it${charge ? " and refund it" : ""}.`,
    `Last error: ${noted.error}`,
  ]
    .filter(Boolean)
    .join(" ");
}
