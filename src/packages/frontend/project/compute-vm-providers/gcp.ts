/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import {
  getGcpMachineTypeOptions,
  getGcpPersistentDiskPriceEstimate,
  getGcpRegionOptions,
  getGcpZoneOptions,
} from "@cocalc/frontend/hosts/providers/registry";
import { MANAGED_COMPUTE_PROVIDER_CAPABILITIES } from "@cocalc/util/compute-vm-providers";
import {
  gcpMachineArchitecture,
  gcpMachineGpu,
  gcpMinimumBootDiskGb,
} from "@cocalc/util/project-host-pricing";
import {
  compatibleOptions,
  regionFromZone,
  selectablePlacementOptions,
} from "./options";
import type { ComputeVmProviderUi } from "./types";

const capabilities = MANAGED_COMPUTE_PROVIDER_CAPABILITIES.gcp;

function minimumBootDiskGb(machineType?: string): number {
  return machineType ? gcpMinimumBootDiskGb(machineType) : 10;
}

export const gcpComputeVmUi: ComputeVmProviderUi = {
  id: "gcp",
  capabilities,
  label: capabilities.label,
  placementPicker: "fields",
  architectures: ["x86_64", "arm64"],
  egressUsdPerGb: 0.1,
  persistentVolumeLabel: "Balanced persistent SSD",

  regionOptions: (hostCatalog, selection) =>
    compatibleOptions(getGcpRegionOptions(hostCatalog, selection)),

  zoneOptions: (hostCatalog, selection) =>
    compatibleOptions(getGcpZoneOptions(hostCatalog, selection)),

  machineOptions: (hostCatalog, selection, opts) =>
    (opts?.includeUnpriced ? selectablePlacementOptions : compatibleOptions)(
      getGcpMachineTypeOptions(hostCatalog, selection),
    ).filter(
      ({ value }) =>
        gcpMachineArchitecture(value) === selection.architecture &&
        // Windows VMs have no GPU drivers.
        (selection.operating_system !== "windows" || !gcpMachineGpu(value)),
    ),

  machineChangeOptions: (hostCatalog, selection, vm) =>
    compatibleOptions(getGcpMachineTypeOptions(hostCatalog, selection)).filter(
      ({ value }) => {
        if (gcpMachineArchitecture(value) !== vm.architecture) return false;
        // GPUs come with the machine type, so they must not change.
        const gpu = gcpMachineGpu(value);
        return (
          (gpu?.type ?? null) === (vm.gpu_type ?? null) &&
          Number(gpu?.count ?? 0) === Number(vm.gpu_count ?? 0)
        );
      },
    ),

  listPlacements: () => [],

  machineGpu: (machineType) => {
    const gpu = gcpMachineGpu(machineType);
    return gpu ? { type: gpu.type, count: Number(gpu.count ?? 0) } : undefined;
  },

  minimumBootDiskGb: (_hostCatalog, selection) =>
    minimumBootDiskGb(selection.machine_type),

  machinePatch: (_hostCatalog, selection, machineType, current) => {
    const windows = selection.operating_system === "windows";
    const gpu = machineType ? gcpMachineGpu(machineType) : undefined;
    return {
      machine_type: machineType,
      gpu_count: gpu?.count ?? 0,
      boot_disk_gb: Math.max(
        Number(current.bootDiskGb ?? (windows ? 80 : 20)),
        windows ? 50 : minimumBootDiskGb(machineType),
      ),
    };
  },

  persistentDiskPriceEstimate: (hostCatalog, selection, pricingSettings) =>
    getGcpPersistentDiskPriceEstimate(
      hostCatalog,
      {
        region: selection.region || regionFromZone(selection.zone),
        zone: selection.zone,
        storage_mode: "persistent",
        disk_type: capabilities.defaultVolumeDiskType,
        disk_gb: selection.disk_gb,
        pricing_settings: pricingSettings,
      },
      pricingSettings,
    ),

  defaultPlacement: ({
    catalog,
    hostCatalog,
    selection,
    bootDiskGb,
    rankRegions,
  }) => {
    const defaults = catalog.defaults;
    let zone = defaults.zone;
    let region = defaults.region;
    if (rankRegions) {
      // the nearest compatible region and its first zone
      const placement = { ...selection, region: undefined, zone: undefined };
      const nearestRegion = rankRegions(
        gcpComputeVmUi.regionOptions(hostCatalog, placement),
      )[0]?.value;
      const nearestZone = nearestRegion
        ? gcpComputeVmUi.zoneOptions(hostCatalog, {
            ...placement,
            region: nearestRegion,
          })[0]?.value
        : undefined;
      zone = nearestZone ?? defaults.zone;
      region = regionFromZone(zone);
    }
    const machine_type = defaults.machine_type;
    return {
      architecture: "x86_64",
      region,
      zone,
      machine_type,
      provider_platform: undefined,
      gpu_type: undefined,
      gpu_count: 0,
      pricing_model: "on_demand",
      boot_disk_gb: Math.max(
        Number(bootDiskGb ?? defaults.boot_disk_gb ?? 20),
        minimumBootDiskGb(machine_type),
      ),
    };
  },
};
