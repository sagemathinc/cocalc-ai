/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import type {
  CloudProvider,
  HostRuntime,
  HostSpec,
  RemoteInstance,
} from "@cocalc/cloud";
import type {
  ManagedComputeProviderCapabilities,
  ManagedComputeProviderId,
} from "@cocalc/util/compute-vm-providers";
import type { ComputeVmConfig } from "../config";
import type { ComputeVmRow, ComputeVolumeRow } from "../types";

export type {
  ManagedComputeProviderCapabilities,
  ManagedComputeProviderId,
} from "@cocalc/util/compute-vm-providers";

/** The @cocalc/cloud SDK calls the generic lifecycle code makes. */
export type ManagedComputeCloud = CloudProvider & {
  getInstance: NonNullable<CloudProvider["getInstance"]>;
  /** every instance whose name starts with namePrefix, with the id the
   * provider assigned it (all pages) */
  listInstances: NonNullable<CloudProvider["listInstances"]>;
};

export type ManagedComputeInstanceStatus =
  | "starting"
  | "running"
  | "stopping"
  | "stopped"
  | "error";

export interface ManagedComputeProviderContext {
  config: ComputeVmConfig;
  creds: any;
}

export interface ProviderInventoryInstance {
  provider: ManagedComputeProviderId;
  instance_id: string;
  name?: string;
  status?: string;
  region?: string;
  zone?: string;
}

export interface ProviderInventoryDisk {
  provider: ManagedComputeProviderId;
  name: string;
  id?: string;
  region?: string;
  zone?: string;
}

export interface ProviderInventoryAddress {
  provider: ManagedComputeProviderId;
  id: string;
  name?: string;
  ip?: string;
  region?: string;
}

/** What the generic inventory pass hands to each provider: which resources
 * this deployment expects, and how to recognize names it owns. */
export interface ProviderInventoryRequest {
  vms: ComputeVmRow[];
  volumes: ComputeVolumeRow[];
  /** providers used by at least one of the given VMs or volumes */
  providers: Set<ManagedComputeProviderId>;
  config: ComputeVmConfig;
  includeVmName: (name?: string) => boolean;
  includeDiskName: (name?: string) => boolean;
  includeAddress: (opts: { name?: string; id: string }) => boolean;
}

export interface ProviderInventory {
  instances: ProviderInventoryInstance[];
  disks: ProviderInventoryDisk[];
  addresses: ProviderInventoryAddress[];
  /** this provider's disks and addresses were listed (not skipped) */
  observed: boolean;
}

export interface OrphanProviderResource {
  provider: ManagedComputeProviderId;
  resource_id: string;
  resource_name?: string;
  region?: string;
  zone?: string;
}

export interface ProviderVolumeSpec {
  name: string;
  size_gb: number;
  disk_type: ComputeVolumeRow["disk_type"];
  labels: Record<string, string>;
}

export interface ProviderComputeVolumeOps {
  ensure(volume: ComputeVolumeRow, spec: ProviderVolumeSpec, creds: any): any;
  inspect(volume: ComputeVolumeRow, creds: any): any;
  resize(
    volume: ComputeVolumeRow,
    spec: { name: string; size_gb: number },
    creds: any,
  ): Promise<void>;
  delete(volume: ComputeVolumeRow, creds: any): Promise<void>;
  /** capabilities.homeVolumeAttach "after-create": attach the VM's home
   * volume to its running instance and return the /dev/disk/by-id path the
   * provider reports for it. */
  attachToRunningVm?(
    vm: ComputeVmRow,
    volume: ComputeVolumeRow,
    creds: any,
  ): Promise<{ device?: string }>;
  /** Detach a home volume from its stopped VM, keeping the boot disk. The
   * caller has already proven ownership of both resources. */
  detachFromStoppedVm(
    vm: ComputeVmRow,
    volume: ComputeVolumeRow,
    config: ComputeVmConfig,
  ): Promise<void>;
}

/**
 * Everything provider-specific about managed compute VMs goes through one of
 * these. Generic code in ../provider.ts (and the worker, API and funding code
 * through capabilities) must never compare provider ids.
 *
 * Adding a provider: implement this interface in a new file next to gcp.ts
 * and nebius.ts, add its capabilities to @cocalc/util/compute-vm-providers,
 * and register it in ./index.ts.
 */
export interface ManagedComputeProviderAdapter {
  readonly id: ManagedComputeProviderId;
  readonly capabilities: Readonly<ManagedComputeProviderCapabilities>;
  /** @cocalc/cloud SDK used for the generic create/start/stop/status calls. */
  readonly cloud: ManagedComputeCloud;

  /** Compute config plus provider credentials for a region. */
  getContext(region?: string): Promise<ManagedComputeProviderContext>;

  // ---- instance spec and bootstrap ----
  /** CPU count for a machine type when the VM row does not record it. */
  machineCpuCount?(machineType: string): number | undefined;
  /** Memory in GiB for a machine type when the VM row does not record it. */
  machineMemoryGiB?(machineType: string): number | undefined;
  /** Network tags of the instance spec. */
  specTags(config: ComputeVmConfig): string[] | undefined;
  /** Provider-specific instance spec metadata (images, address, disks). */
  specMetadata(
    vm: ComputeVmRow,
    pricingModel: ComputeVmRow["effective_pricing_model"],
  ): Record<string, unknown>;
  /** Final spec sent to the provider, from the generic managed spec. */
  resolveSpec(
    vm: ComputeVmRow,
    managed: HostSpec,
    pricingModel: ComputeVmRow["effective_pricing_model"],
    volume?: ComputeVolumeRow,
  ): Promise<HostSpec>;
  /** Provider-specific runtime metadata for SDK calls on an instance. */
  runtimeMetadata(vm: ComputeVmRow): Record<string, unknown>;
  /** Bootstrap script lines that install the managed authorized_keys. */
  bootstrapSshKeysScript(encodedKeys: string): string;
  /** Bootstrap script lines that preserve the SSH host identity, if any. */
  bootstrapSshHostIdentityScript(): string;
  /** Block device of an attached home volume inside the VM. */
  homeVolumeDevicePath(
    volume: Pick<ComputeVolumeRow, "provider_disk_id">,
  ): string;

  // ---- instance lifecycle ----
  /** What the instance's own state means, or undefined if the state is empty or not
   * one that is known: then nothing is done, and it is an error. "stopped" ends the
   * charge for a running VM. */
  instanceStatus(
    instance: RemoteInstance,
  ): ManagedComputeInstanceStatus | undefined;
  /** Network the instance is placed in, if the provider needs one. */
  resolveSubnetwork(vm: ComputeVmRow): Promise<string | undefined>;
  /** Verify the provider network lockdown before creating an instance. */
  assertNetworkSecurity(config: ComputeVmConfig): Promise<void>;
  /** Verify an observed instance has the managed network lockdown. */
  assertInstanceSecurity(
    vm: ComputeVmRow,
    instance: RemoteInstance,
    config: ComputeVmConfig,
    subnetwork: string | undefined,
  ): Promise<void>;
  /** Delete the instance and its boot disk, keeping any home volume. Between the
   * two it must call `assertGone`, which throws if the instance still exists. */
  deleteVm(
    runtime: HostRuntime,
    creds: any,
    assertGone: () => Promise<void>,
  ): Promise<void>;
  /** Change the machine type of a stopped instance in place. Only called
   * when capabilities.machineTypeChange is "in-place". */
  setMachineType?(
    runtime: HostRuntime,
    machineType: string,
    creds: any,
  ): Promise<void>;
  /** Apply a pricing model to a stopped instance (in place, or by deleting
   * the instance for replacement). */
  setPricingModel(
    runtime: HostRuntime,
    pricingModel: "spot" | "on_demand",
    creds: any,
  ): Promise<void>;
  /** The id of the instance with this exact name in `scope` (its region,
   * and zone where names are unique per zone), or undefined when there is
   * none. Throws when the provider cannot be asked or cannot see that scope,
   * and when more than one instance has the name: a lookup that cannot
   * tell must never answer "none". */
  findInstanceIdByName(
    name: string,
    scope: { region: string; zone?: string | null },
    creds: any,
    /** ids of instances known not to be the VM's (conflicting ones) */
    exclude?: string[],
  ): Promise<string | undefined>;
  /** Whether an instance with this id exists in `scope` (its region, and
   * zone where names are unique per zone). Throws when the provider cannot
   * be asked or cannot see that scope: never "gone" then. */
  instanceExists(
    instanceId: string,
    scope: { region: string; zone?: string | null },
    creds: any,
  ): Promise<boolean>;
  /** Where instance names are unique: per zone (GCP, whose instance id is
   * its name) or per provider account (Nebius). */
  readonly instanceNamesUniquePer: "zone" | "account";
  /** The provider account these creds act in (GCP project, Nebius parent
   * project): a create records it, and a lookup in another account fails
   * rather than finding "none" there. */
  scopeAccount(creds: any): string | undefined;
  /** Delete only the instance, keeping its disks and address. Providers
   * without this cannot replace an instance. */
  deleteInstanceOnly?(runtime: HostRuntime, creds: any): Promise<void>;
  /** For providers whose stopped VMs keep their boot disk, and only for
   * deleteProviderComputeServerForGood, which has the rules. */
  readonly bootDisk?: {
    /** The disks with this id, or exactly this name. Throws when the provider can't
     * be asked or can't see where they would be: never "none" then. */
    find(
      disk: { id?: string; name: string },
      creds: any,
    ): Promise<{ id: string; name: string }[]>;
    delete(id: string, creds: any): Promise<void>;
  };
  /** Install the managed SSH key set on a running Linux or Windows VM. */
  ensureSshAccess(
    vm: ComputeVmRow,
    creds: any,
    controller: { publicKey: string; privateKeyPath: string },
  ): Promise<void>;

  // ---- public address ----
  ensurePublicAddress(vm: ComputeVmRow): Promise<{ id: string; ip: string }>;
  ensurePublicAddressAttached(vm: ComputeVmRow): Promise<void>;
  releasePublicAddress(vm: ComputeVmRow): Promise<void>;

  // ---- spot ----
  /** Whether Spot capacity is available now for this VM. */
  probeSpot(vm: ComputeVmRow): Promise<boolean>;
  /** For a provider-stopped Spot VM: its cap when the stop was because the
   * price rose above it (capabilities.spotPricing === "max-price"). */
  spotPriceStopCap?(vm: ComputeVmRow): Promise<string | undefined>;
  /** Why an observed stopped instance must be replaced before it starts. */
  instanceReplacementReason?(
    vm: ComputeVmRow,
    instance: { metadata?: Record<string, any> },
  ): Promise<string | undefined>;

  // ---- metering ----
  /** Public egress bytes in [start, end); 0 if egress is not metered. */
  publicEgressBytes(opts: {
    vm: ComputeVmRow;
    start: Date;
    end: Date;
  }): Promise<number>;

  // ---- volumes (capabilities.supportsPersistentVolumes) ----
  readonly volumes?: ProviderComputeVolumeOps;

  // ---- inventory and orphans ----
  /** This deployment's provider resources; undefined if this provider is
   * not configured or not in use. */
  listInventory(
    request: ProviderInventoryRequest,
  ): Promise<ProviderInventory | undefined>;
  /** Orphan mutations; the caller has already proven ownership. Orphan
   * instances are stopped and deleted through `cloud`. */
  deleteOrphanAddress(resource: OrphanProviderResource): Promise<void>;
  deleteOrphanBootDisk(
    resource: OrphanProviderResource,
    config: ComputeVmConfig,
    name: string,
  ): Promise<void>;
}

/** The provider has no capacity for this machine in this region right now.
 * Adapters throw it from create; the worker leaves the VM stopped with a
 * clear error instead of retrying in a loop. */
export class ComputeCapacityError extends Error {
  readonly code = "compute_capacity";
  constructor(
    readonly machine_type: string,
    readonly region: string,
  ) {
    super(`no capacity for ${machine_type} in ${region} right now`);
    this.name = "ComputeCapacityError";
  }
}

export function isComputeCapacityError(
  err: unknown,
): err is ComputeCapacityError {
  return (err as any)?.code === "compute_capacity";
}
