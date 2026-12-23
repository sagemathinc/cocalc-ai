/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

import { getManagedComputeProviderCapabilities } from "@cocalc/util/compute-vm-providers";
import type { ComputeVmRow } from "./types";

// metadata key: the instance generation for which the provider is known to
// have created boot storage (an accepted create, or an inspection that found
// the instance).
export const BOOT_STORAGE_GENERATION = "boot_storage_generation";

/** The provider is known to have had an instance of the VM's current
 * generation. */
export function instanceExisted(
  vm: Pick<ComputeVmRow, "instance_generation" | "ready_at" | "metadata">,
): boolean {
  return (
    // its create was accepted, or it was found
    vm.metadata?.[BOOT_STORAGE_GENERATION] === vm.instance_generation ||
    // it became ready (recorded before this key existed)
    (!!vm.ready_at && vm.metadata?.provider_generation_provisioning !== true)
  );
}

/** Evidence that the VM has boot storage that is billable while it is
 * stopped. A generation's instance-tracking row and its provider name are
 * written before the create, so they are not evidence; nor is a /home
 * volume, which is billed as a volume. */
export function vmHasBootStorage(
  vm: Pick<
    ComputeVmRow,
    "provider" | "instance_generation" | "ready_at" | "metadata"
  >,
): boolean {
  if (instanceExisted(vm)) return true;
  const recorded = vm.metadata?.[BOOT_STORAGE_GENERATION];
  // an earlier generation's boot disk, which the provider keeps when the
  // instance is deleted (a stop or a replacement of the instance)
  const capabilities = getManagedComputeProviderCapabilities(vm.provider);
  return (
    !capabilities.stopKeepsInstance &&
    capabilities.stoppedVmKeepsBootDisk &&
    (typeof recorded === "number" || !!vm.ready_at)
  );
}
