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
