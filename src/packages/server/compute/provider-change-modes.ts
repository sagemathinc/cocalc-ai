/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Provider-neutral rules derived from the managed compute capabilities: which
// changes a stopped VM accepts, how its boot disk is sized, and how often an
// incomplete provider stop is retried. Pure functions, so every provider's
// behaviour is covered by unit tests without a database or cloud.

import {
  getManagedComputeProviderCapabilities,
  type ManagedComputeProviderCapabilities,
  type ManagedComputeProviderId,
} from "@cocalc/util/compute-vm-providers";
import type { RemoteInstance } from "@cocalc/cloud";

type Capabilities = Pick<
  ManagedComputeProviderCapabilities,
  "label" | "machineTypeChange" | "pricingModelChange"
>;

/** Throw if the provider cannot change this property of a stopped VM. */
export function assertStoppedVmChangeSupported(
  provider: ManagedComputeProviderId,
  change: "machine type" | "pricing model",
  capabilities: Capabilities = getManagedComputeProviderCapabilities(provider),
): void {
  const mode =
    change === "machine type"
      ? capabilities.machineTypeChange
      : capabilities.pricingModelChange;
  if (mode === "unsupported") {
    throw new Error(
      `${capabilities.label} VMs cannot change their ${change}; create a new VM instead`,
    );
  }
}

/** Whether the provider can change a stopped VM's pricing model at all; the
 * worker's automatic Spot fallback and return to Spot depend on it. */
export function pricingModelChangeSupported(
  provider: ManagedComputeProviderId,
  capabilities: Pick<
    ManagedComputeProviderCapabilities,
    "pricingModelChange"
  > = getManagedComputeProviderCapabilities(provider),
): boolean {
  return capabilities.pricingModelChange !== "unsupported";
}

/** The boot disk size for a new VM, or an error describing the valid range.
 * When the machine fixes its boot disk, the machine's disk is used and the
 * site's max_boot_disk_gb does not apply. */
export function resolveNewVmBootDiskGb(opts: {
  requested: unknown;
  operating_system: "linux" | "windows";
  machine_type: string;
  minimum_boot_disk_gb: number;
  max_boot_disk_gb: number;
  boot_disk_fixed_by_machine: boolean;
}): number {
  if (opts.boot_disk_fixed_by_machine) {
    const fixed = opts.minimum_boot_disk_gb;
    if (
      opts.requested != null &&
      opts.requested !== "" &&
      Number(opts.requested) !== fixed
    ) {
      throw new Error(
        `the boot disk of ${opts.machine_type} is fixed at ${fixed} GB`,
      );
    }
    return fixed;
  }
  const bootDiskGb = Number(
    opts.requested ?? (opts.operating_system === "windows" ? 80 : 20),
  );
  const minimumBootDiskGb =
    opts.operating_system === "windows" ? 50 : opts.minimum_boot_disk_gb;
  if (
    !Number.isInteger(bootDiskGb) ||
    bootDiskGb < minimumBootDiskGb ||
    bootDiskGb > opts.max_boot_disk_gb
  ) {
    throw new Error(
      `boot_disk_gb must be an integer from ${minimumBootDiskGb} to ${opts.max_boot_disk_gb} for ${opts.machine_type}`,
    );
  }
  return bootDiskGb;
}

/** A provider sets instance.metadata.provider_stop_incomplete when an
 * instance it reports as stopped still holds resources that a completed stop
 * releases (e.g. shut off but not hibernated, and so billed in full). */
export function providerStopIncomplete(
  instance: Pick<RemoteInstance, "metadata"> | undefined,
): boolean {
  return instance?.metadata?.provider_stop_incomplete === true;
}

export const INCOMPLETE_STOP_RETRY_LIMIT = 3;

/** What the owner sees while a VM's stop is not confirmed: set on the VM after
 * the retries, and cleared once the provider confirms the stop. */
export const INCOMPLETE_STOP_ERROR =
  "the cloud provider has not confirmed that this VM stopped, so it may still be charged as running; stop it again, or delete it";

/** What the owner sees while an automatic delete waits for the VM's stop. */
export const DELETE_WAITS_FOR_STOP =
  "this VM is to be deleted automatically, but the cloud provider has not confirmed that it stopped; it may still be charged. If you delete it yourself, that is not waited for much longer, and what it has not written to its home volume yet can be lost. If this lasts, please make a support request";

export function incompleteStopAttempts(vm: {
  metadata?: { provider_observation?: { incomplete_stop_attempts?: unknown } };
}): number {
  const attempts = Number(
    vm.metadata?.provider_observation?.incomplete_stop_attempts ?? 0,
  );
  return Number.isInteger(attempts) && attempts > 0 ? attempts : 0;
}

/** Retry a stop that is incomplete, or not confirmed, until the limit, then
 * report it on the VM. */
export function incompleteStopDecision(
  attempts: number,
): { action: "retry"; attempt: number } | { action: "give-up"; error: string } {
  if (attempts < INCOMPLETE_STOP_RETRY_LIMIT) {
    return { action: "retry", attempt: attempts + 1 };
  }
  return {
    action: "give-up",
    error: INCOMPLETE_STOP_ERROR,
  };
}
