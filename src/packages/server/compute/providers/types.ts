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
import {
  MANAGED_COMPUTE_PROVIDER_CAPABILITIES,
  type ManagedComputeProviderCapabilities,
  type ManagedComputeProviderId,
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
};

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
  /** told of each disk as its page of the listing arrives, before any
   * other page or service is waited on */
  onDiskSeen?: (disk: {
    provider: ManagedComputeProviderId;
    name: string;
    id?: string;
    status?: string;
  }) => Promise<void>;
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

/** A machine a provider offers, and whether it is in stock now. */
export interface ProviderStockMachine {
  provider: ManagedComputeProviderId;
  region: string;
  machine_type: string;
  cpu: number;
  ram_gb: number;
  gpu_type: string | null;
  gpu_count: number;
  /** VRAM per GPU, if the provider reports it */
  gpu_memory_gb?: number;
  in_stock: boolean;
}

export interface ProviderVolumeSpec {
  name: string;
  size_gb: number;
  disk_type: ComputeVolumeRow["disk_type"];
  labels: Record<string, string>;
}

/** Told of a positive sighting of a volume that may be the row's (its name
 * listed, its recorded id read, a create's response): kept on the row before
 * any further request that could fail. Throws (retryably) when it can't be
 * kept, so nothing proceeds on an unrecorded sighting. */
export type ProviderVolumeSeenHook = (seen: {
  state: string;
  id?: string;
  name?: string;
}) => Promise<void>;

export interface ProviderComputeVolumeOps {
  /** `beforeCreate` records the create attempt (and throws when it can't be
   * recorded): awaited immediately before the call that may create, after
   * any lookup, adoption or deferral the adapter does itself. Never on a
   * path that defers: a deferral that recorded an attempt would move its
   * own window forward and never create. (Where the lookup and the create
   * are one provider call, it is awaited before that call.) */
  ensure(
    volume: ComputeVolumeRow,
    spec: ProviderVolumeSpec,
    creds: any,
    beforeCreate: () => Promise<void>,
    onSeen?: ProviderVolumeSeenHook,
  ): any;
  inspect(
    volume: ComputeVolumeRow,
    creds: any,
    onSeen?: ProviderVolumeSeenHook,
  ): any;
  /** For settling a volume that never became ready: true only on an
   * explicit, complete, authoritative answer that the provider has no
   * volume of its name; false when any volume of its name is found (no
   * proof of identity needed); throws on anything ambiguous (an incomplete
   * list, an error, a malformed reply). Read-only: it makes its own provider
   * context and refuses rather than do any first-use setup there. A provider
   * without it can't have a volume settled that way. */
  settlementAbsent?(volume: ComputeVolumeRow): Promise<boolean>;
  resize(
    volume: ComputeVolumeRow,
    spec: { name: string; size_gb: number },
    creds: any,
  ): Promise<void>;
  delete(
    volume: ComputeVolumeRow,
    creds: any,
    onSeen?: ProviderVolumeSeenHook,
  ): Promise<void>;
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
  /** Final spec sent to the provider, from the generic managed spec.
   * hostKey: the new instance's hub-generated SSH host private key, for an
   * adapter that builds its own bootstrap (carriesInstanceHostKey). */
  resolveSpec(
    vm: ComputeVmRow,
    managed: HostSpec,
    pricingModel: ComputeVmRow["effective_pricing_model"],
    volume?: ComputeVolumeRow,
    bootstrap?: { hostKey?: string },
  ): Promise<HostSpec>;
  /** The create channel (user_data, the pod's entrypoint) can carry a
   * hub-generated SSH host private key for a new cloud /home instance, and
   * the provider doesn't hand it back in runtime metadata the hub stores
   * (see vm-host-key.ts). */
  carriesInstanceHostKey?: boolean;
  /** Provider-specific runtime metadata for SDK calls on an instance. */
  runtimeMetadata(vm: ComputeVmRow): Record<string, unknown>;
  /** Bootstrap script lines that install the managed authorized_keys. */
  bootstrapSshKeysScript(encodedKeys: string): string;
  /** Bootstrap script lines that preserve the SSH host identity, if any. */
  bootstrapSshHostIdentityScript(): string;
  /** Block device of an attached home volume inside the VM. */
  homeVolumeDevicePath(
    volume: Pick<ComputeVolumeRow, "provider_disk_id" | "metadata">,
  ): string;

  // ---- instance lifecycle ----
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
  /** Delete the instance and its boot disk, keeping any home volume. */
  deleteVm(runtime: HostRuntime, creds: any): Promise<void>;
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
  /** Delete only the instance, keeping its disks and address. Providers
   * without this cannot replace an instance. */
  deleteInstanceOnly?(runtime: HostRuntime, creds: any): Promise<void>;
  /** Delete a stopped VM's boot disk, whose instance is already deleted
   * by id (any instance still left with the VM's name is deleted first),
   * by its recorded id and by its name; throws unless no disk of that name
   * is left. Only for providers whose stops keep the boot disk
   * (stoppedVmKeepsBootDisk), for the VMs whose stop must not keep it (a
   * cloud /home VM). */
  deleteBootDisk?(vm: ComputeVmRow, creds: any): Promise<void>;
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

  // ---- capacity ----
  /** The machines offered now, each with whether it is in stock (from the
   * catalog, cached briefly), to suggest alternatives to a machine with no
   * capacity. Undefined if the provider is off or reports no stock. */
  listStockMachines?(): Promise<ProviderStockMachine[] | undefined>;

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

/** "no capacity in Hyperstack NORWAY-1 for n3-RTX-A4000x1 right now" */
export function noCapacityText(opts: {
  provider?: ManagedComputeProviderId;
  region: string;
  machine_type: string;
}): string {
  const label = opts.provider
    ? (MANAGED_COMPUTE_PROVIDER_CAPABILITIES[opts.provider]?.label ??
      opts.provider)
    : undefined;
  return `no capacity in ${label ? `${label} ` : ""}${opts.region} for ${opts.machine_type} right now`;
}

/** The provider has no capacity for this machine in this region right now.
 * Adapters throw it from create or start; the worker leaves the VM stopped
 * with this plain reason (plus what is in stock instead) rather than
 * retrying in a loop. `detail` is what the provider said, if anything. */
export class ComputeCapacityError extends Error {
  readonly code = "compute_capacity";
  constructor(
    readonly machine_type: string,
    readonly region: string,
    message?: string,
    readonly provider?: ManagedComputeProviderId,
    readonly detail?: string,
  ) {
    super(
      message ??
        `${noCapacityText({ provider, region, machine_type })}${
          detail ? ` (${detail})` : ""
        }`,
    );
    this.name = "ComputeCapacityError";
  }
}

/** A quota of ours at the provider leaves no room for this machine in this
 * region; the message is complete and says what to do. */
export class ComputeQuotaError extends ComputeCapacityError {
  constructor(
    machine_type: string,
    region: string,
    readonly quota: string,
    message: string,
  ) {
    super(machine_type, region, message);
    this.name = "ComputeQuotaError";
  }
}

export function isComputeQuotaError(err: unknown): err is ComputeQuotaError {
  return isComputeCapacityError(err) && !!(err as any)?.quota;
}

export function isComputeCapacityError(
  err: unknown,
): err is ComputeCapacityError {
  return (err as any)?.code === "compute_capacity";
}
