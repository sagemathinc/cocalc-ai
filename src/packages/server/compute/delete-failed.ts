/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// What is said about a VM that isn't deleted yet. Everybody who can see the VM reads
// it, not only its owner. The provider's own error is for admins (it stays in the
// VM's metadata, or in vm.error, and in the log).

import { vmHasBootStorage } from "./boot-storage";
import {
  deleteCanBeCancelled,
  deleteWaitsForStop,
  owedStop,
  unconfirmedDelete,
  vmDeletedAt,
} from "./contract";
import { hasCourseVmFunding, hasPersonalVmFunding } from "./funding/vm-funding";
import type { ComputeVmRow } from "./types";

// when the VM's current generation first ran
type RanAt = Date | null | undefined;

interface Charge {
  text: string;
  // something was charged since the provider first refused to delete the VM
  refund: boolean;
}

const utc = (at: Date) =>
  `${at.toISOString().slice(0, 16).replace("T", " ")} UTC`;

/** A VM that was course-funded, and that its owner continued on their own money: the
 * same meter as for a course, but the owner pays, within the limit that they approved
 * (vm-settlement.ts): the run until authorized_until, the disk (always priced) until
 * storage_delete_at, and nothing if the VM never ran on that money. */
function personalCharge(vm: ComputeVmRow, ranAt: RanAt): Charge | undefined {
  const { binding } = vm.metadata.billing.course_funding;
  if (!binding || !ranAt) return;
  const end = new Date(binding.storage_delete_at);
  if (Date.now() >= end.valueOf()) {
    return {
      text: `Its owner is not charged for running it or for its disk after ${utc(end)}, when the funding that they approved ended.`,
      refund: Date.parse(unconfirmedDelete(vm)?.since ?? "") < end.valueOf(),
    };
  }
  const runEnd = new Date(binding.authorized_until);
  const run =
    vm.stopped_at || owedStop(vm)
      ? ""
      : Date.now() < runEnd.valueOf()
        ? `for it as running until it stops, at most until ${utc(runEnd)}, and from then on only `
        : "nothing more for running it, and once it has stopped only ";
  return {
    text: `Its owner is charged ${run}for its disk until it is gone, at most until ${utc(end)}, and never more than the limit that they approved.`,
    refund: true,
  };
}

/** To its owner's account, while the VM isn't deleted; undefined if nothing is. */
function whatIsCharged(vm: ComputeVmRow, ranAt: RanAt): Charge | undefined {
  if (hasPersonalVmFunding(vm)) return personalCharge(vm, ranAt);
  const text = ordinaryCharge(vm);
  return text ? { text, refund: true } : undefined;
}

function ordinaryCharge(vm: ComputeVmRow): string | undefined {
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

const askSupport = (vm: ComputeVmRow, charge: Charge | undefined) =>
  deleteNeedsSupport(vm)
    ? `If it is your VM, please make a support request, so that a person can look into it${charge?.refund ? " and refund it" : ""}.`
    : undefined;

const canStart = (vm: ComputeVmRow) =>
  deleteCanBeCancelled(vm)
    ? "To keep the VM, its owner can start it."
    : undefined;

/** As long as the provider refuses to delete the VM, or doesn't confirm that it did.
 * Undefined if that isn't so. */
export function deleteFailedText(
  vm: ComputeVmRow,
  ranAt: RanAt,
): string | undefined {
  if (
    !unconfirmedDelete(vm) ||
    vm.desired_state !== "deleted" ||
    vmDeletedAt(vm) ||
    deleteWaitsForStop(vm)
  )
    return;
  const charge = whatIsCharged(vm, ranAt);
  return [
    "The cloud provider has not deleted this VM yet. CoCalc keeps trying.",
    charge?.text,
    canStart(vm),
    askSupport(vm, charge),
  ]
    .filter(Boolean)
    .join(" ");
}

/** While an automatic delete waits for the VM's stop. */
export function deleteWaitsText(
  vm: ComputeVmRow,
  ranAt: RanAt,
): string | undefined {
  if (!deleteWaitsForStop(vm)) return;
  const charge = whatIsCharged(vm, ranAt);
  return [
    "This VM is to be deleted automatically, but the cloud provider has not confirmed that it stopped.",
    charge?.text,
    "If its owner deletes it, that is not waited for much longer, and what it has not written to its home volume yet can be lost.",
    canStart(vm),
    askSupport(vm, charge),
  ]
    .filter(Boolean)
    .join(" ");
}
