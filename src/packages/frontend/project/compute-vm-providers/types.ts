/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The frontend half of a managed "Virtual Machines" provider: how the VM and
// volume dialogs offer its placements and machines, and how they price its
// disks. The server half is @cocalc/server/compute/providers; properties both
// halves share are capabilities in @cocalc/util/compute-vm-providers.
//
// The dialogs never compare provider ids: they call these methods or check a
// capability, so adding a provider is one adapter here plus a registry line.

import type { ComponentType, CSSProperties } from "react";
import type { ComputeCatalog } from "@cocalc/conat/hub/api/compute";
import type { HostCatalog } from "@cocalc/conat/hub/api/hosts";
import type {
  ManagedComputeProviderCapabilities,
  ManagedComputeProviderId,
} from "@cocalc/util/compute-vm-providers";
import type {
  HostFieldOption,
  ProviderPriceEstimate,
  ProviderSelection,
} from "@cocalc/frontend/hosts/providers/registry";

export type VmArchitecture = "x86_64" | "arm64";

/** A machine and where it runs. */
export interface ComputeVmMachineChoice {
  region: string;
  machineType: string;
  platform?: string;
  gpuLabel?: string;
  gpuCount: number;
}

/** One machine that can be created now: what a capacity picker lists. */
export interface ComputeVmPlacement extends ComputeVmMachineChoice {
  key: string;
  label: string;
  /** Customer price per hour on demand, when known. */
  hourlyUsd?: number;
  /** Memory of one GPU in GB, when known. */
  gpuMemoryGb?: number;
  /** vCPUs and RAM of the machine, when known. */
  cpu?: number;
  ramGb?: number;
  /** How likely a start finds capacity now, from the provider's own stock or
   * capacity report ("unknown" when it reports none). Not a promise: a start
   * can still find none. */
  availability?: ComputeVmAvailability;
}

export type ComputeVmAvailability = "high" | "medium" | "low" | "unknown";

/** The placement and hardware fields of a VM draft that an adapter fills in. */
export interface ComputeVmPlacementPatch {
  architecture?: VmArchitecture;
  region?: string;
  zone?: string;
  machine_type?: string;
  provider_platform?: string;
  gpu_type?: string;
  gpu_count?: number;
  pricing_model?: "spot" | "on_demand";
  boot_disk_gb?: number;
}

export interface CapacityPickerProps {
  catalog?: HostCatalog;
  selection: ProviderSelection;
  disabled?: boolean;
  onPricingModelChange: (value: "spot" | "on_demand") => void;
  onSelect: (choice: ComputeVmMachineChoice) => void;
}

export interface CapacityNoticeProps {
  catalog?: HostCatalog;
  selection: ProviderSelection;
  style?: CSSProperties;
}

export interface ComputeVmProviderUi {
  id: ManagedComputeProviderId;
  capabilities: Readonly<ManagedComputeProviderCapabilities>;
  /** Label of a provider-managed location, e.g. in messages and pickers. */
  label: string;
  /** How the create dialog chooses placement and machine.
   * "fields": region, zone, GPU and machine selects.
   * "capacity-picker": one list of machines that can be created now, each
   * with its region; the picker also chooses the pricing model. */
  placementPicker: "fields" | "capacity-picker";
  /** The capacity picker and the notice shown when changing machine type,
   * for "capacity-picker" providers. */
  CapacityPicker?: ComponentType<CapacityPickerProps>;
  CapacityNotice?: ComponentType<CapacityNoticeProps>;
  /** CPU architectures offered, the default first. */
  architectures: readonly VmArchitecture[];
  /** Price of public egress per GB, when capabilities.egressBilled. */
  egressUsdPerGb: number;
  /** Typical time from a start request until SSH is ready, for a progress
   * hint; undefined shows none. */
  expectedStartMs?: number;
  /** Name of the persistent volume disk, e.g. "Persistent SSD". */
  persistentVolumeLabel: string;

  regionOptions(
    hostCatalog: HostCatalog | undefined,
    selection: ProviderSelection,
  ): HostFieldOption[];
  zoneOptions(
    hostCatalog: HostCatalog | undefined,
    selection: ProviderSelection,
  ): HostFieldOption[];
  /** Machines for a new VM with this selection (architecture, GPU, OS).
   * includeUnpriced keeps machines whose price is not known right now (a
   * course template stays valid while prices are missing). */
  machineOptions(
    hostCatalog: HostCatalog | undefined,
    selection: ProviderSelection,
    opts?: { includeUnpriced?: boolean },
  ): HostFieldOption[];
  /** Machines a stopped VM may change to: same architecture and GPUs. */
  machineChangeOptions(
    hostCatalog: HostCatalog | undefined,
    selection: ProviderSelection,
    vm: {
      architecture: VmArchitecture;
      gpu_type?: string | null;
      gpu_count?: number | null;
    },
  ): HostFieldOption[];
  /** Placements that can be created now, for capacity pickers and course
   * templates; empty for "fields" providers. */
  listPlacements(
    hostCatalog: HostCatalog | undefined,
    selection: ProviderSelection,
  ): ComputeVmPlacement[];
  /** GPUs built into a machine type, for providers whose machine types
   * include their GPUs; undefined otherwise. */
  machineGpu(machineType: string): { type?: string; count: number } | undefined;
  /** Smallest boot disk this machine accepts (Linux). */
  minimumBootDiskGb(
    hostCatalog: HostCatalog | undefined,
    selection: ProviderSelection,
  ): number;
  /** Fields to set when this machine is chosen (GPU count, boot disk). */
  machinePatch(
    hostCatalog: HostCatalog | undefined,
    selection: ProviderSelection,
    machineType: string | undefined,
    current: { bootDiskGb?: number },
  ): ComputeVmPlacementPatch;
  /** The running price of the machine in this selection, for providers
   * whose catalog prices machines itself (no project-host price helper). */
  machinePriceEstimate?(
    hostCatalog: HostCatalog | undefined,
    selection: ProviderSelection,
    pricingSettings: ProviderSelection["pricing_settings"],
  ): ProviderPriceEstimate | undefined;
  persistentDiskPriceEstimate(
    hostCatalog: HostCatalog | undefined,
    selection: ProviderSelection,
    pricingSettings: ProviderSelection["pricing_settings"],
  ): ProviderPriceEstimate | undefined;
  /** Placement and hardware for a new VM: the initial draft, or after
   * switching to this provider. */
  defaultPlacement(ctx: {
    catalog: ComputeCatalog;
    hostCatalog: HostCatalog | undefined;
    selection: ProviderSelection;
    bootDiskGb?: number;
    /** Ranks regions, e.g. nearest first; options in, options out. */
    rankRegions?: (options: HostFieldOption[]) => HostFieldOption[];
  }): ComputeVmPlacementPatch;
}
