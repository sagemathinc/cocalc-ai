/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Which stopped cloud /home VMs may move to another region or provider, and
// what a provider change resets. Plain helpers (not hub RPCs), used by the
// machine-type change in server/conat/api/compute.ts.

import type { getComputeVmConfig } from "@cocalc/server/compute/config";
import { managedComputeVmProviderName } from "@cocalc/server/compute/resource-names";
import type { ComputeVmRow } from "@cocalc/server/compute/types";
import {
  effectiveVmCapabilities,
  getManagedComputeProviderCapabilities,
  type ManagedComputeProviderId,
} from "@cocalc/util/compute-vm-providers";

/** Providers whose VMs can keep /home in cloud storage: a cloud /home
 * VM's stop keeps nothing there (a new server, boot disk and address each
 * start; on Nebius the stop deletes the boot disk its other VMs keep), the
 * hub's static sb-cloud binary runs on their image, and their bootstrap
 * makes sshd read keys only from outside /home. GCP (whose egress is
 * expensive) is not one yet. */
export const CLOUD_HOME_PROVIDERS: ManagedComputeProviderId[] = [
  "runpod",
  "hyperstack",
  "nebius",
];

/** A stopped VM may move to another region of its provider only when
 * nothing of it is tied to a location: /home in cloud storage (no volume,
 * no boot disk kept) on a provider whose public address comes with each
 * new instance. */
export function stoppedVmMayMoveRegion(
  vm: Pick<ComputeVmRow, "provider" | "home_volume_id" | "metadata">,
): boolean {
  return (
    !vm.home_volume_id &&
    vm.metadata?.cloud_home === true &&
    CLOUD_HOME_PROVIDERS.includes(vm.provider) &&
    !effectiveVmCapabilities(vm).stoppedVmKeepsBootDisk
  );
}

/** What a stopped cloud /home VM leaves to delete where it was, when it
 * moves to another region or provider (metadata.old_location_cleanup). */
export interface OldLocationCleanup {
  provider: ManagedComputeProviderId;
  region: string;
  /** the instance's id there, and its name */
  instance_id: string;
  instance_name: string;
  /** the boot disk's name there, and its recorded id */
  boot_disk_name: string;
  boot_disk_provider_id?: string;
}

/** The work action that deletes what a moved VM left where it was. */
export const OLD_LOCATION_CLEANUP_ACTION = "cleanup_old_location";

/** The cleanup a move needs where the VM was, if any. A stopped cloud /home
 * VM has no boot disk (its stop, or its given-up start, deleted it), but on
 * a provider whose other stopped VMs keep theirs (Nebius) one left by a bug
 * or an older version would be billed in a region nothing looks at again:
 * as a defense, any instance and boot disk of the VM's name there are
 * deleted, by durable work the move does not wait for. Providers whose
 * stops keep nothing (Hyperstack, RunPod) need none. */
export function oldLocationCleanupForMove(
  vm: Pick<
    ComputeVmRow,
    "provider" | "region" | "provider_instance_id" | "boot_disk_id" | "metadata"
  >,
  to: { provider: ManagedComputeProviderId; region: string },
): OldLocationCleanup | undefined {
  if (to.provider === vm.provider && to.region === vm.region) return;
  if (
    !getManagedComputeProviderCapabilities(vm.provider).stoppedVmKeepsBootDisk
  )
    return;
  const bootDiskId = vm.metadata?.runtime?.diskIds?.boot;
  return {
    provider: vm.provider,
    region: vm.region,
    instance_id: vm.provider_instance_id,
    instance_name: `${vm.metadata?.provider_instance_name ?? vm.provider_instance_id}`,
    boot_disk_name: vm.boot_disk_id,
    ...(bootDiskId ? { boot_disk_provider_id: `${bootDiskId}` } : {}),
  };
}

/** Why a move must wait: the last move's cleanup is still pending (one at
 * a time, so none is ever dropped, and a VM never returns to a location
 * whose leftovers are being deleted). */
export function pendingOldLocationCleanupError(
  vm: Pick<ComputeVmRow, "metadata">,
): string | undefined {
  const pending = vm.metadata?.old_location_cleanup;
  if (!pending) return;
  return `this VM's previous location (${pending.provider} ${pending.region}) is still being cleaned up; try moving it again in a few minutes`;
}

/** The row changes (besides machine, location and rates) when a stopped
 * cloud /home VM moves to another provider. Everything that belongs to the
 * old provider goes: the instance's id and name (named again within the new
 * provider's name length; the id is the name until the new provider's first
 * instance gets its own id, see providerInstanceNeverCreated), the boot disk
 * name, any address left over, the last instance's runtime and the
 * provider's observations of it, and the count of failed starts there. The
 * error of the last start (e.g. no capacity there) no longer applies.
 * Everything else is provider-neutral and kept: cloud /home and its volumes,
 * SSH keys and project access, the hostname, billing and funding, the
 * schedule. The next start begins a new instance generation, so it gets a
 * new SSH host key pin; the per-VM SSH identity is the VM's, not the
 * provider's. */
export function stoppedVmProviderChangeUpdates(
  vm: Pick<ComputeVmRow, "id" | "metadata">,
  provider: ManagedComputeProviderId,
  environment: Awaited<ReturnType<typeof getComputeVmConfig>>["environment"],
): Partial<ComputeVmRow> & { metadata: Record<string, any> } {
  const name = managedComputeVmProviderName(
    vm.id,
    environment,
    getManagedComputeProviderCapabilities(provider).maxResourceNameLength,
    provider,
  );
  const {
    runtime: _runtime,
    provider_observation: _observation,
    provision_failures: _failures,
    ...metadata
  } = vm.metadata ?? {};
  return {
    provider,
    provider_instance_id: name,
    boot_disk_id: `${name}-boot`,
    public_ip: null,
    public_ssh_port: null,
    public_address_id: null,
    observed_bootstrap_revision: null,
    error: null,
    metadata: { ...metadata, provider_instance_name: name },
  };
}
