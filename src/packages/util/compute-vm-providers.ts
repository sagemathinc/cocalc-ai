/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The managed "Virtual Machines" providers and what each one supports. This
// is the single list of provider ids: validators, SQL arrays and UI choices
// derive from it. Code that needs a provider property reads a capability here
// instead of comparing provider ids; provider-specific server operations go
// through the adapter registry in @cocalc/server/compute/providers.

import { NEBIUS_SPOT_OFFERED } from "@cocalc/util/consts/nebius-spot";

export const MANAGED_COMPUTE_PROVIDER_IDS = [
  "gcp",
  "nebius",
  "hyperstack",
  "runpod",
] as const;

export type ManagedComputeProviderId =
  (typeof MANAGED_COMPUTE_PROVIDER_IDS)[number];

/** The site setting that turns each provider on or off for managed VMs. The
 * switch alone decides: a provider whose switch is off is hidden, and new
 * VMs, new volumes and starts on it are refused, whether or not its
 * credentials are set. Nebius shares the "Enable Nebius Cloud" switch with
 * dedicated VMs. */
export const COMPUTE_VM_PROVIDER_ENABLED_SETTING: Record<
  ManagedComputeProviderId,
  string
> = {
  gcp: "compute_vm_gcp_enabled",
  nebius: "project_hosts_nebius_enabled",
  hyperstack: "compute_vm_hyperstack_enabled",
  runpod: "compute_vm_runpod_enabled",
};

/** Whether the provider's switch is on in these (parsed) server settings. */
export function isComputeVmProviderEnabled(
  provider: ManagedComputeProviderId,
  settings: Record<string, unknown> | null | undefined,
): boolean {
  return settings?.[COMPUTE_VM_PROVIDER_ENABLED_SETTING[provider]] === true;
}

/** "in-place": the provider changes the stopped instance.
 * "replace-instance": the next start provisions a new instance; disks and
 *   address are kept. Requires stopKeepsInstance false: nothing deletes a
 *   kept instance when the change is made, so a start would boot the old
 *   machine or pricing while billing the new one.
 * "unsupported": the API rejects the change. */
export type ComputeProviderChangeMode =
  | "in-place"
  | "replace-instance"
  | "unsupported";

export interface ManagedComputeProviderCapabilities {
  /** Short name used in messages, e.g. "zone is required for GCP managed compute". */
  label: string;
  /** Instances and volumes are zonal: requests name a zone, and the region is
   * derived from it. */
  supportsZones: boolean;
  /** Spot pricing is offered at all. */
  supportsSpot: boolean;
  /** Spot is limited to GPU machines that the catalog marks preemptible. */
  spotRequiresPreemptibleGpuMachine: boolean;
  /** "catalog": Spot rates come from the daily price catalog.
   * "max-price": a Spot rate comes from a live quote and the VM's cap, and the
   * provider stops the VM when the price rises above the cap (#684). */
  spotPricing: "catalog" | "max-price";
  /** Persistent home volumes can be created and attached. */
  supportsPersistentVolumes: boolean;
  /** Volume sizes must be a multiple of this; undefined means any integer. */
  volumeSizeIncrementGb?: number;
  /** Disk type of new home volumes and boot-disk rate estimates. */
  defaultVolumeDiskType: "balanced" | "ssd";
  /** Machine type used to price a standalone volume, if the rate estimator
   * needs one. */
  volumePricingMachineType?: string;
  /** Default boot disk size offered by the catalog. */
  defaultBootDiskGb: number;
  /** Public egress is metered and billed to the VM's payer. */
  egressBilled: boolean;
  /** Windows VMs are supported. */
  windowsSupported: boolean;
  /** "reserved-attach": a reserved static address is attached to the running
   * instance. "instance-spec": a preallocated address is bound in the
   * immutable instance spec; without one the provider assigns an address that
   * is observed after creation. */
  publicAddressModel: "reserved-attach" | "instance-spec";
  /** An intentional stop keeps the instance. When false, the instance is
   * deleted while its disks and address are kept, and the next start
   * provisions a new instance. */
  stopKeepsInstance: boolean;
  /** How a stopped VM's pricing model is changed; see ComputeProviderChangeMode. */
  pricingModelChange: ComputeProviderChangeMode;
  /** How a stopped VM's machine type is changed; see ComputeProviderChangeMode. */
  machineTypeChange: ComputeProviderChangeMode;
  /** The boot disk is part of the machine type (e.g. a flavor's root disk):
   * its size comes from the machine, not from the request, so the site's
   * max_boot_disk_gb limit does not apply to it. */
  bootDiskFixedByMachine: boolean;
  /** Deleting a VM first stops its instance. False when a stop is slow or
   * changes billing in a way a delete does not need (e.g. a hibernate). */
  stopBeforeDelete: boolean;
  /** "metadata": managed SSH keys are kept in instance metadata and the
   * startup script. "ssh": the controller pushes keys over SSH; a VM that
   * lost them is repaired by replacing its instance. */
  sshKeySync: "metadata" | "ssh";
  /** Until the provider assigns an instance id, the instance name is stored
   * as a provisional id. */
  provisionalInstanceIds: boolean;
  /** "optional": a VM may run without a /home volume (/home is then on its
   * boot disk, which a stop keeps). "recommended": a stop deletes the
   * instance and its boot disk, so a VM has a /home volume unless it was
   * explicitly created with a temporary /home, erased at every stop.
   * "required": every VM has one. */
  homeVolume: "optional" | "recommended" | "required";
  /** How the /home volume reaches a new instance. "in-spec": it is part of
   * the instance spec and the bootstrap mounts it at a fixed device path.
   * "after-create": it is attached once the instance runs; the attach
   * reports its device path, and the worker mounts /home over SSH.
   * "provider-mount": it is part of the instance spec and the provider
   * itself mounts it (a network filesystem) at /home; there is no block
   * device, and ownership and modes on it may not be enforced. */
  homeVolumeAttach: "in-spec" | "after-create" | "provider-mount";
  /** Whether volumes can be enlarged: "online" (attached or not),
   * "offline" (only while detached or the VM is stopped), "unsupported". */
  volumeResize: "online" | "offline" | "unsupported";
  /** Machine changes on a stopped VM: "same-gpu" keeps the GPU type and
   * count; "any-machine-in-region" allows any machine in the VM's region (a
   * stopped VM has no instance, and its /home volume is regional). Per VM,
   * read it through effectiveVmCapabilities: a cloud /home VM may take any
   * machine. */
  stoppedMachineChange: "same-gpu" | "any-machine-in-region";
  /** A stopped VM still has (and bills) its boot disk. False when a stop
   * deletes the boot disk with the instance: a stopped VM then costs only
   * its /home volume, billed as a volume. Per VM, read it through
   * effectiveVmCapabilities: a cloud /home VM never keeps one. */
  stoppedVmKeepsBootDisk: boolean;
  /** Longest provider resource name (VMs, volumes, ...) the provider
   * accepts; undefined when names of any length the namer makes fit. */
  maxResourceNameLength?: number;
  /** Resource names never include the deployment namespace
   * (COCALC_COMPUTE_DEPLOYMENT_ID): the provider isolates each site its own
   * way (Hyperstack: an environment under the site's namespace), so names
   * stay the same whether or not the variable is set. */
  namesIndependentOfDeployment?: true;
  /** The adapter itself decides that a resource is gone, only from an
   * authoritative answer (Hyperstack: HTTP 404 on a read by id). Its errors
   * are never read as absence by message ("not found" may come from an
   * upstream 503): they propagate. */
  authoritativeAbsence?: true;
  /** The SSH identity the worker uses to reach the VM. "bay": the bay's
   * host-owner key. "per-vm": a key pair per VM, stored encrypted in the
   * owning bay's database (server/compute/vm-ssh-identity.ts). */
  controllerSshIdentity: "bay" | "per-vm";
  /** The instance is a container (no systemd, no cloud-init): its bootstrap
   * is the container's entrypoint, which ends by running sshd. */
  containerInstance?: boolean;
}

export const MANAGED_COMPUTE_PROVIDER_CAPABILITIES: Readonly<
  Record<ManagedComputeProviderId, Readonly<ManagedComputeProviderCapabilities>>
> = {
  gcp: {
    label: "GCP",
    supportsZones: true,
    supportsSpot: true,
    spotRequiresPreemptibleGpuMachine: false,
    spotPricing: "catalog",
    supportsPersistentVolumes: true,
    volumeSizeIncrementGb: undefined,
    defaultVolumeDiskType: "balanced",
    volumePricingMachineType: "e2-standard-2",
    defaultBootDiskGb: 20,
    egressBilled: true,
    windowsSupported: true,
    publicAddressModel: "reserved-attach",
    stopKeepsInstance: true,
    pricingModelChange: "in-place",
    machineTypeChange: "in-place",
    bootDiskFixedByMachine: false,
    stopBeforeDelete: true,
    sshKeySync: "metadata",
    provisionalInstanceIds: false,
    homeVolume: "optional",
    homeVolumeAttach: "in-spec",
    volumeResize: "online",
    stoppedMachineChange: "same-gpu",
    stoppedVmKeepsBootDisk: true,
    controllerSshIdentity: "bay",
  },
  nebius: {
    label: "Nebius",
    supportsZones: false,
    // on-demand only until Nebius spot pricing is supported (#684)
    supportsSpot: NEBIUS_SPOT_OFFERED,
    spotRequiresPreemptibleGpuMachine: true,
    spotPricing: "max-price",
    supportsPersistentVolumes: true,
    volumeSizeIncrementGb: 93,
    defaultVolumeDiskType: "ssd",
    volumePricingMachineType: undefined,
    defaultBootDiskGb: 40,
    egressBilled: false,
    windowsSupported: false,
    publicAddressModel: "instance-spec",
    stopKeepsInstance: false,
    pricingModelChange: "replace-instance",
    // a stale preset is detected at start and the instance replaced
    machineTypeChange: "replace-instance",
    bootDiskFixedByMachine: false,
    stopBeforeDelete: true,
    sshKeySync: "ssh",
    provisionalInstanceIds: true,
    homeVolume: "optional",
    homeVolumeAttach: "in-spec",
    volumeResize: "online",
    stoppedMachineChange: "same-gpu",
    stoppedVmKeepsBootDisk: true,
    controllerSshIdentity: "bay",
  },
  // Stop deletes the instance and its boot disk; /home lives on a network
  // volume attached after the instance runs (design v3, William Dec 11 2026).
  hyperstack: {
    label: "Hyperstack",
    // checked live: VM, volume, environment and keypair names <= 50
    maxResourceNameLength: 50,
    namesIndependentOfDeployment: true,
    authoritativeAbsence: true,
    supportsZones: false,
    // on-demand only in the first version
    supportsSpot: false,
    spotRequiresPreemptibleGpuMachine: false,
    spotPricing: "catalog",
    supportsPersistentVolumes: true,
    volumeSizeIncrementGb: undefined,
    defaultVolumeDiskType: "ssd",
    volumePricingMachineType: undefined,
    defaultBootDiskGb: 100,
    egressBilled: false,
    windowsSupported: false,
    publicAddressModel: "instance-spec",
    stopKeepsInstance: false,
    pricingModelChange: "unsupported",
    machineTypeChange: "replace-instance",
    bootDiskFixedByMachine: true,
    stopBeforeDelete: false,
    sshKeySync: "ssh",
    provisionalInstanceIds: false,
    homeVolume: "recommended",
    homeVolumeAttach: "after-create",
    volumeResize: "unsupported",
    stoppedMachineChange: "any-machine-in-region",
    stoppedVmKeepsBootDisk: false,
    controllerSshIdentity: "per-vm",
  },
  // A RunPod "VM" is a Secure Cloud pod (a container). Stop deletes the pod;
  // /home is a RunPod network volume in the pod's data center, which RunPod
  // mounts itself. SSH is the pod's public TCP mapping of port 22 (a random
  // port), never RunPod's SSH proxy (William, Dec 14 2026).
  runpod: {
    label: "RunPod",
    supportsZones: false,
    supportsSpot: false,
    spotRequiresPreemptibleGpuMachine: false,
    spotPricing: "catalog",
    supportsPersistentVolumes: true,
    volumeSizeIncrementGb: undefined,
    defaultVolumeDiskType: "ssd",
    volumePricingMachineType: undefined,
    // the container disk (scratch, deleted with the pod)
    defaultBootDiskGb: 40,
    egressBilled: false,
    windowsSupported: false,
    publicAddressModel: "instance-spec",
    stopKeepsInstance: false,
    pricingModelChange: "unsupported",
    machineTypeChange: "replace-instance",
    // every pod gets its machine's container disk (scratch, gone on stop)
    bootDiskFixedByMachine: true,
    stopBeforeDelete: false,
    sshKeySync: "ssh",
    provisionalInstanceIds: false,
    homeVolume: "recommended",
    homeVolumeAttach: "provider-mount",
    // RunPod can grow a network volume, but not shrink it
    volumeResize: "offline",
    stoppedMachineChange: "any-machine-in-region",
    stoppedVmKeepsBootDisk: false,
    controllerSshIdentity: "per-vm",
    containerInstance: true,
  },
};

export function isManagedComputeProviderId(
  value: unknown,
): value is ManagedComputeProviderId {
  return (MANAGED_COMPUTE_PROVIDER_IDS as readonly unknown[]).includes(value);
}

/** Capabilities of a known provider; throws for an unknown id so that a new
 * provider can never silently inherit another provider's behaviour. */
export function getManagedComputeProviderCapabilities(
  id: ManagedComputeProviderId,
): Readonly<ManagedComputeProviderCapabilities> {
  if (!isManagedComputeProviderId(id)) {
    throw new Error(`unknown managed compute provider '${id}'`);
  }
  return MANAGED_COMPUTE_PROVIDER_CAPABILITIES[id];
}

/** Capabilities for an untrusted value, or undefined if it is not a managed
 * compute provider id. */
export function findManagedComputeProviderCapabilities(
  value: unknown,
): Readonly<ManagedComputeProviderCapabilities> | undefined {
  return isManagedComputeProviderId(value)
    ? MANAGED_COMPUTE_PROVIDER_CAPABILITIES[value]
    : undefined;
}

/** The default boot disk of a cloud /home VM where its size is a choice
 * (not fixed by the machine): /home is restored onto it at every start, and
 * a disk is billed only while the VM runs, so it is generous. The machine's
 * minimum wins if larger. */
export const CLOUD_HOME_DEFAULT_BOOT_DISK_GB = 100;

/** A VM whose /home lives in the site's cloud storage (it has no /home
 * volume): restored at every start, saved periodically and before every
 * stop. */
export function vmHasCloudHome(vm: {
  home_volume_id?: string | null;
  metadata?: Record<string, any> | null;
}): boolean {
  return !vm.home_volume_id && vm.metadata?.cloud_home === true;
}

type VmCapabilityInput = {
  provider: unknown;
  home_volume_id?: string | null;
  metadata?: Record<string, any> | null;
};

/** A provider's capabilities as they hold for one VM (see
 * effectiveVmCapabilities). */
export function applyVmCapabilityOverrides(
  capabilities: Readonly<ManagedComputeProviderCapabilities>,
  vm: VmCapabilityInput,
): Readonly<ManagedComputeProviderCapabilities> {
  if (!vmHasCloudHome(vm)) return capabilities;
  // A cloud /home VM keeps nothing when it stops, on every provider (owner
  // decision, Dec 16 2026): its stop saves /home, then deletes the instance
  // AND its boot disk. A stopped one has no boot disk (it costs nothing as a
  // VM) and nothing ties it to a machine.
  return {
    ...capabilities,
    stoppedVmKeepsBootDisk: false,
    stoppedMachineChange: "any-machine-in-region",
  };
}

/** The capabilities that hold for one VM: its provider's, except where the
 * VM's own storage changes them (a cloud /home VM keeps no boot disk when
 * stopped, whatever its provider does for other VMs). Code reading a
 * capability for a specific VM uses this, not the provider's. Throws for
 * an unknown provider. */
export function effectiveVmCapabilities(
  vm: VmCapabilityInput & { provider: ManagedComputeProviderId },
): Readonly<ManagedComputeProviderCapabilities> {
  return applyVmCapabilityOverrides(
    getManagedComputeProviderCapabilities(vm.provider),
    vm,
  );
}

/** effectiveVmCapabilities for an untrusted provider value: undefined if it
 * is not a managed compute provider id. */
export function findEffectiveVmCapabilities(
  vm: VmCapabilityInput,
): Readonly<ManagedComputeProviderCapabilities> | undefined {
  const capabilities = findManagedComputeProviderCapabilities(vm.provider);
  return capabilities
    ? applyVmCapabilityOverrides(capabilities, vm)
    : undefined;
}

/** Provider ids that have a capability, e.g. for SQL filters. */
export function managedComputeProviderIdsWhere(
  predicate: (capabilities: ManagedComputeProviderCapabilities) => boolean,
): ManagedComputeProviderId[] {
  return MANAGED_COMPUTE_PROVIDER_IDS.filter((id) =>
    predicate(MANAGED_COMPUTE_PROVIDER_CAPABILITIES[id]),
  );
}
