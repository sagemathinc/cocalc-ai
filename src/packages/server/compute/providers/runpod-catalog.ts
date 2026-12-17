/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The RunPod machines CoCalc offers as managed VMs: Secure Cloud GPU pods (1,
// 2, 4 or 8 GPUs of a type) and CPU pods, in the data centers that have
// network volumes (a VM's /home is a network volume in its pod's data
// center). Read with the site's API key from RunPod's REST catalog (the key
// needs catalog:read) and cached briefly. The selection itself is pure and
// tested.
//
// Prices are RunPod's Secure Cloud list prices: per GPU (or per vCPU) per
// hour, plus the container disk while the pod runs; a network volume is
// billed per GB-month whether the VM runs or not.

import { createHash } from "node:crypto";
import {
  getCpuCatalog,
  getGpuCatalog,
  runpodRequest,
  type RunpodAvailability,
  type RunpodCpuType,
  type RunpodGpuType,
} from "@cocalc/cloud/runpod/client";
import { getServerSettings } from "@cocalc/database/settings/server-settings";

export const RUNPOD_CATALOG_CACHE_MS = 5 * 60_000;
/** GPU counts offered per pod. */
export const RUNPOD_GPU_COUNTS = [1, 2, 4, 8] as const;
/** Managed VMs need at least this much memory (as on the other providers). */
export const RUNPOD_MIN_RAM_GB = 8;
/** The container disk (scratch, deleted with the pod) a VM gets. */
export const RUNPOD_CONTAINER_DISK_GB = 40;
const HOURS_PER_MONTH = 730;

export interface RunpodDataCenter {
  id: string;
  name?: string;
  networkVolumeTypes?: string[];
  networkVolumePrice?: {
    standardPerGbMonth?: number;
    highPerformancePerGbMonth?: number;
  };
  podDiskPrice?: { containerDiskPerGbMonth?: number };
}

export interface RunpodCatalogData {
  /** GPU types by pod GPU count */
  gpus: Record<number, RunpodGpuType[]>;
  cpus: RunpodCpuType[];
  dataCenters: RunpodDataCenter[];
}

export interface RunpodMachine {
  /** CoCalc's machine type, e.g. "rtx-a4000-x1" or "cpu3c-8vcpu" */
  name: string;
  /** the data center */
  region: string;
  cpu: number;
  ram_gb: number;
  /** the container disk */
  disk_gb: number;
  gpu_type: string | null;
  gpu_count: number;
  /** VRAM per GPU in GB */
  gpu_memory_gb?: number;
  /** RunPod's availability in this data center */
  stock: RunpodAvailability | string;
  in_stock: boolean;
  /** list price, before the site surcharge */
  usd_per_hour: number;
  instance_usd_per_hour: number;
  disk_usd_per_hour: number;
  /** what a pod create needs */
  runpod: {
    gpu_id?: string;
    gpu_count?: number;
    cpu_id?: string;
    vcpu?: number;
  };
}

export async function getRunpodComputeSettings(): Promise<{
  apiKey?: string;
  enabled: boolean;
}> {
  const settings: any = await getServerSettings();
  const apiKey = `${settings.runpod_api_key ?? ""}`.trim() || undefined;
  return { apiKey, enabled: settings.compute_vm_runpod_enabled === true };
}

/** "NVIDIA RTX A4000" -> "rtx-a4000" */
export function runpodGpuSlug(gpuId: string): string {
  return gpuId
    .replace(/^(nvidia|amd)\s+/i, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function runpodGpuMachineType(gpuId: string, count: number): string {
  return `${runpodGpuSlug(gpuId)}-x${count}`;
}

export function runpodCpuMachineType(cpuId: string, vcpu: number): string {
  return `${cpuId.toLowerCase()}-${vcpu}vcpu`;
}

function hasNetworkVolumes(dc: RunpodDataCenter): boolean {
  return (dc.networkVolumeTypes ?? []).includes("STANDARD");
}

function containerDiskUsdPerHour(dc: RunpodDataCenter | undefined): number {
  const perGbMonth = Number(dc?.podDiskPrice?.containerDiskPerGbMonth);
  return Number.isFinite(perGbMonth) && perGbMonth > 0
    ? (perGbMonth * RUNPOD_CONTAINER_DISK_GB) / HOURS_PER_MONTH
    : 0;
}

/** A network volume's list price per GB-hour in a data center. */
export function runpodVolumeUsdPerGbHour(
  data: Pick<RunpodCatalogData, "dataCenters">,
  dataCenter?: string,
): number | undefined {
  const prices = data.dataCenters
    .filter((dc) => hasNetworkVolumes(dc))
    .filter((dc) => !dataCenter || dc.id === dataCenter)
    .map((dc) => Number(dc.networkVolumePrice?.standardPerGbMonth))
    .filter((p) => Number.isFinite(p) && p > 0);
  if (!prices.length) return undefined;
  // a quote without a data center uses the highest, never undercharging
  return Math.max(...prices) / HOURS_PER_MONTH;
}

function powersOfTwo(min: number, max: number): number[] {
  const out: number[] = [];
  for (let v = 1; v <= max; v *= 2) if (v >= min) out.push(v);
  return out;
}

/** The machines CoCalc offers, in data centers with network volumes: Secure
 * Cloud GPU types with a list price, in counts up to RunPod's maximum, and
 * CPU flavors (power-of-two vCPUs) with at least RUNPOD_MIN_RAM_GB. Sorted by
 * data center, then GPU count, then price. */
export function runpodMachines(data: RunpodCatalogData): RunpodMachine[] {
  const dataCenters = new Map(
    data.dataCenters.filter(hasNetworkVolumes).map((dc) => [dc.id, dc]),
  );
  const machines: RunpodMachine[] = [];
  for (const count of RUNPOD_GPU_COUNTS) {
    for (const gpu of data.gpus[count] ?? []) {
      const perGpu = Number(gpu.price?.secure);
      if (!gpu.id || gpu.secure === false || !(perGpu > 0)) continue;
      const maxCount = Number(gpu.maxCount?.secure ?? 0);
      if (maxCount > 0 && count > maxCount) continue;
      const ram = Number(gpu.minRam ?? 0);
      if (ram > 0 && ram < RUNPOD_MIN_RAM_GB) continue;
      for (const placement of gpu.dataCenters ?? []) {
        const dc = dataCenters.get(placement.id);
        if (!dc) continue;
        const disk = containerDiskUsdPerHour(dc);
        const instance = perGpu * count;
        const availability = `${placement.availability ?? "NONE"}`;
        machines.push({
          name: runpodGpuMachineType(gpu.id, count),
          region: dc.id,
          cpu: Number(gpu.minVcpuCount ?? 0),
          ram_gb: ram,
          disk_gb: RUNPOD_CONTAINER_DISK_GB,
          gpu_type: gpu.name || gpu.id,
          gpu_count: count,
          gpu_memory_gb: gpu.memory,
          stock: availability,
          in_stock: availability !== "NONE",
          usd_per_hour: instance + disk,
          instance_usd_per_hour: instance,
          disk_usd_per_hour: disk,
          runpod: { gpu_id: gpu.id, gpu_count: count },
        });
      }
    }
  }
  for (const cpu of data.cpus) {
    const perVcpu = Number((cpu.price as any)?.securePerVcpu);
    if (!cpu.id || !(perVcpu > 0)) continue;
    const ramPerVcpu = Number(cpu.ramGbPerVcpu ?? 0);
    const diskPerVcpu = Number(cpu.maxContainerDiskGbPerVcpu ?? 0);
    for (const vcpu of powersOfTwo(
      Number(cpu.vcpu?.min ?? 2),
      Number(cpu.vcpu?.max ?? 32),
    )) {
      const ram = ramPerVcpu * vcpu;
      if (ram < RUNPOD_MIN_RAM_GB) continue;
      // a CPU pod's container disk is capped per vCPU
      if (diskPerVcpu > 0 && diskPerVcpu * vcpu < RUNPOD_CONTAINER_DISK_GB) {
        continue;
      }
      for (const placement of cpu.dataCenters ?? []) {
        const dc = dataCenters.get(placement.id);
        if (!dc) continue;
        const disk = containerDiskUsdPerHour(dc);
        const instance = perVcpu * vcpu;
        const availability = `${placement.availability ?? "NONE"}`;
        machines.push({
          name: runpodCpuMachineType(cpu.id, vcpu),
          region: dc.id,
          cpu: vcpu,
          ram_gb: ram,
          disk_gb: RUNPOD_CONTAINER_DISK_GB,
          gpu_type: null,
          gpu_count: 0,
          stock: availability,
          in_stock: availability !== "NONE",
          usd_per_hour: instance + disk,
          instance_usd_per_hour: instance,
          disk_usd_per_hour: disk,
          runpod: { cpu_id: cpu.id, vcpu },
        });
      }
    }
  }
  return machines.sort(
    (a, b) =>
      a.region.localeCompare(b.region) ||
      a.gpu_count - b.gpu_count ||
      a.usd_per_hour - b.usd_per_hour ||
      a.name.localeCompare(b.name),
  );
}

let cache:
  | { key: string; at: number; data: Promise<RunpodCatalogData> }
  | undefined;

/** GPU types (per count), CPU flavors and data centers, cached per key. */
export async function loadRunpodCatalogData(
  apiKey: string,
  now = Date.now(),
  opts: { fresh?: boolean } = {},
): Promise<RunpodCatalogData> {
  const key = createHash("sha256").update(apiKey).digest("hex");
  if (
    !opts.fresh &&
    cache &&
    cache.key === key &&
    now - cache.at < RUNPOD_CATALOG_CACHE_MS
  ) {
    return await cache.data;
  }
  const data = (async () => {
    const [gpuLists, cpus, dcs] = await Promise.all([
      Promise.all(RUNPOD_GPU_COUNTS.map((n) => getGpuCatalog(apiKey, n))),
      getCpuCatalog(apiKey),
      runpodRequest<{ dataCenters?: RunpodDataCenter[] }>(
        apiKey,
        "GET",
        "/catalog/datacenters",
      ),
    ]);
    const gpus: Record<number, RunpodGpuType[]> = {};
    RUNPOD_GPU_COUNTS.forEach((n, i) => (gpus[n] = gpuLists[i]));
    return {
      gpus,
      cpus,
      dataCenters: Array.isArray(dcs?.dataCenters) ? dcs!.dataCenters : [],
    };
  })();
  cache = { key, at: now, data };
  try {
    return await data;
  } catch (err) {
    if (cache?.data === data) cache = undefined;
    throw err;
  }
}

export function resetRunpodCatalogCacheForTesting(): void {
  cache = undefined;
}

/** The offered machines, or undefined when RunPod VMs are off or not
 * configured. */
export async function loadRunpodMachines(): Promise<
  RunpodMachine[] | undefined
> {
  const { apiKey, enabled } = await getRunpodComputeSettings();
  if (!apiKey || !enabled) return undefined;
  return runpodMachines(await loadRunpodCatalogData(apiKey));
}

/** A machine by name and data center for pricing and creates, whether or
 * not RunPod VMs are currently offered (existing VMs stay manageable). */
export async function findRunpodMachine(
  name: string,
  region: string,
  opts: { fresh?: boolean } = {},
): Promise<RunpodMachine | undefined> {
  const { apiKey } = await getRunpodComputeSettings();
  if (!apiKey) return undefined;
  return runpodMachines(
    await loadRunpodCatalogData(apiKey, Date.now(), opts),
  ).find((m) => m.name === name && m.region === region);
}

/** A network volume's list price per GB-hour (in a data center, if given). */
export async function loadRunpodVolumeUsdPerGbHour(
  dataCenter?: string,
): Promise<number | undefined> {
  const { apiKey } = await getRunpodComputeSettings();
  if (!apiKey) return undefined;
  return runpodVolumeUsdPerGbHour(
    await loadRunpodCatalogData(apiKey),
    dataCenter,
  );
}

/** The catalog a client sees: data centers, and the offered machines with
 * the customer price (list price plus the site surcharge). */
export function runpodHostCatalog(
  machines: RunpodMachine[],
  surchargeFraction: number,
  volumeUsdPerGbHour?: number,
): {
  provider: string;
  entries: { kind: string; scope: string; payload: any }[];
} {
  const factor = 1 + Math.max(0, surchargeFraction || 0);
  return {
    provider: "runpod",
    entries: [
      {
        kind: "regions",
        scope: "global",
        payload: Array.from(new Set(machines.map((m) => m.region))).map(
          (name) => ({ name }),
        ),
      },
      {
        kind: "machines",
        scope: "global",
        payload: machines.map((m) => ({
          ...m,
          customer_usd_per_hour: m.usd_per_hour * factor,
        })),
      },
      ...(volumeUsdPerGbHour != null && Number.isFinite(volumeUsdPerGbHour)
        ? [
            {
              kind: "volume_price",
              scope: "global",
              payload: {
                customer_usd_per_gb_hour: volumeUsdPerGbHour * factor,
              },
            },
          ]
        : []),
    ],
  };
}

/** The machines in a catalog built by runpodHostCatalog. */
export function runpodCatalogMachines(catalog: {
  entries: { kind: string; scope: string; payload: any }[];
}): RunpodMachine[] {
  const payload = catalog.entries.find(
    (e) => e.kind === "machines" && e.scope === "global",
  )?.payload;
  return Array.isArray(payload) ? payload : [];
}
