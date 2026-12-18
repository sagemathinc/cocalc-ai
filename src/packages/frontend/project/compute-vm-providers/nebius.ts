/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { NebiusCapacityNotice } from "@cocalc/frontend/hosts/components/nebius-capacity-notice";
import { NebiusCapacityPicker } from "@cocalc/frontend/hosts/components/nebius-capacity-picker";
import {
  getNebiusMinimumBootDiskGb,
  getNebiusPersistentDiskPriceEstimate,
  getNebiusPlacementOptions,
  getProviderOptions,
  type NebiusPlacementOption,
} from "@cocalc/frontend/hosts/providers/registry";
import { MANAGED_COMPUTE_PROVIDER_CAPABILITIES } from "@cocalc/util/compute-vm-providers";
import { gpuMemoryGb } from "@cocalc/util/compute-vm-gpus";
import { NEBIUS_SPOT_OFFERED } from "@cocalc/util/consts/nebius-spot";
import {
  capacityAvailability,
  compatibleOptions,
  selectablePlacementOptions,
} from "./options";
import type { ComputeVmPlacement, ComputeVmProviderUi } from "./types";

const capabilities = MANAGED_COMPUTE_PROVIDER_CAPABILITIES.nebius;

function placement(option: NebiusPlacementOption): ComputeVmPlacement {
  return {
    key: option.key,
    label: `${option.platformLabel}: ${option.machineType} (${option.region})`,
    region: option.region,
    machineType: option.machineType,
    platform: option.platform,
    gpuLabel: option.gpuLabel,
    gpuCount: option.gpuCount,
    hourlyUsd: option.hourlyRate,
    gpuMemoryGb:
      option.gpuCount > 0
        ? gpuMemoryGb(option.gpuLabel ?? option.platformLabel)
        : undefined,
    cpu: option.cpu,
    ramGb: option.ramGiB,
    availability: capacityAvailability(option.capacity.availabilityLevel),
  };
}

export const nebiusComputeVmUi: ComputeVmProviderUi = {
  id: "nebius",
  capabilities,
  label: capabilities.label,
  placementPicker: "capacity-picker",
  CapacityPicker: NebiusCapacityPicker,
  CapacityNotice: NebiusCapacityNotice,
  architectures: ["x86_64"],
  egressUsdPerGb: 0,
  // a stock-Ubuntu VM like Hyperstack's: 3-5 min to SSH-ready
  expectedStartMs: 5 * 60_000,
  persistentVolumeLabel: "Persistent SSD",

  regionOptions: (hostCatalog, selection) =>
    selectablePlacementOptions(
      getProviderOptions("nebius", hostCatalog, selection).region ?? [],
    ),

  zoneOptions: (hostCatalog, selection) =>
    compatibleOptions(
      getProviderOptions("nebius", hostCatalog, selection).zone ?? [],
    ),

  machineOptions: (hostCatalog, selection, opts) =>
    (opts?.includeUnpriced ? selectablePlacementOptions : compatibleOptions)(
      getProviderOptions("nebius", hostCatalog, selection).machine_type ?? [],
    ),

  // meta.machine, as for the other providers' options: the machine dialog
  // lists GPU and CPU machines by its gpu_count (without it every Nebius
  // machine counted as CPU-only, and none was listed under GPU)
  machineChangeOptions: (hostCatalog, selection) =>
    compatibleOptions(
      getProviderOptions("nebius", hostCatalog, selection).machine_type ?? [],
    ).map((option) => {
      const entry = (option.meta ?? {}) as {
        gpus?: number;
        gpu_label?: string;
      };
      const gpuCount = Number(entry.gpus ?? 0);
      return {
        ...option,
        meta: {
          ...entry,
          machine: {
            gpu_count: gpuCount,
            gpu_type: gpuCount > 0 ? (entry.gpu_label ?? null) : null,
          },
        },
      };
    }),

  listPlacements: (hostCatalog, selection) =>
    (["gpu", "cpu"] as const)
      .flatMap((kind) =>
        getNebiusPlacementOptions(hostCatalog, selection, kind),
      )
      .map(placement),

  // GPUs come with the chosen platform, not the machine type name.
  machineGpu: () => undefined,

  minimumBootDiskGb: (hostCatalog, selection) =>
    getNebiusMinimumBootDiskGb(hostCatalog, selection),

  machinePatch: (hostCatalog, selection, machineType, current) => ({
    machine_type: machineType,
    boot_disk_gb: Math.max(
      Number(current.bootDiskGb ?? 20),
      getNebiusMinimumBootDiskGb(hostCatalog, {
        region: selection.region,
        machine_type: machineType,
      }),
    ),
  }),

  persistentDiskPriceEstimate: (hostCatalog, selection, pricingSettings) =>
    getNebiusPersistentDiskPriceEstimate(
      hostCatalog,
      {
        region: selection.region,
        storage_mode: "persistent",
        disk_type: capabilities.defaultVolumeDiskType,
        disk_gb: selection.disk_gb,
        pricing_settings: pricingSettings,
      },
      pricingSettings,
    ),

  // The first GPU machine available now (Spot when offered), else the first
  // CPU machine at Standard pricing.
  defaultPlacement: ({ catalog, hostCatalog, selection, bootDiskGb }) => {
    const base = {
      ...selection,
      architecture: "x86_64" as const,
      region: undefined,
      zone: undefined,
      machine_type: undefined,
      provider_platform: undefined,
      gpu_type: undefined,
    };
    const gpu = getNebiusPlacementOptions(
      hostCatalog,
      {
        ...base,
        pricing_model: NEBIUS_SPOT_OFFERED ? "spot" : "on_demand",
        disk_gb: Math.max(Number(bootDiskGb ?? 20), 40),
      },
      "gpu",
    )[0];
    const chosen =
      gpu ??
      getNebiusPlacementOptions(
        hostCatalog,
        { ...base, pricing_model: "on_demand" },
        "cpu",
      )[0];
    const region = chosen?.region ?? catalog.defaults.region;
    const machine_type = chosen?.machineType ?? catalog.defaults.machine_type;
    return {
      architecture: "x86_64",
      region,
      zone: undefined,
      machine_type,
      provider_platform: chosen?.platform,
      gpu_type: chosen?.gpuLabel,
      gpu_count: chosen?.gpuCount ?? 0,
      pricing_model: gpu && NEBIUS_SPOT_OFFERED ? "spot" : "on_demand",
      boot_disk_gb: Math.max(
        Number(bootDiskGb ?? catalog.defaults.boot_disk_gb ?? 40),
        getNebiusMinimumBootDiskGb(hostCatalog, { region, machine_type }),
      ),
    };
  },
};
