/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// What to suggest when a VM's machine has no capacity: machines in stock now
// with the same GPU, or at least as much VRAM per GPU (or, for a CPU VM, at
// least as many vCPUs and as much memory). A VM that can only change its
// machine within its region (a /home volume there) gets suggestions from its
// region only; a cloud /home VM can move to any provider and region.

import getLogger from "@cocalc/backend/logger";
import { MANAGED_COMPUTE_PROVIDER_CAPABILITIES } from "@cocalc/util/compute-vm-providers";
import { listComputeProviderAdapters } from "./providers";
import type { ProviderStockMachine } from "./providers/types";
import type { ComputeVmRow } from "./types";

const logger = getLogger("server:compute:capacity");

/** How long a no-capacity stop waits for the catalogs to suggest something. */
export const CAPACITY_SUGGESTION_TIMEOUT_MS = 10_000;

/** "NVIDIA RTX A4000", "RTX-A4000" and "RTX A4000" -> "rtxa4000" */
export function gpuKey(gpu: string | null | undefined): string {
  return `${gpu ?? ""}`
    .toLowerCase()
    .replace(/^(nvidia|amd)\s+/, "")
    .replace(/[^a-z0-9]/g, "");
}

// VRAM per GPU (GB) of GPUs whose provider doesn't report it (Hyperstack).
const KNOWN_VRAM_GB: Record<string, number> = {
  rtxa4000: 16,
  rtxa5000: 24,
  rtxa6000: 48,
  a40: 48,
  l4: 24,
  l40: 48,
  l40s: 48,
  a10: 24,
  a100: 80,
  a10080g: 80,
  a10040g: 40,
  a100pcie: 80,
  a100sxm: 80,
  h100: 80,
  h100pcie: 80,
  h100sxm: 80,
  h100nvl: 94,
  h200: 141,
  rtx2000ada: 16,
  rtx4000ada: 20,
  rtx6000ada: 48,
  rtx3090: 24,
  rtx4090: 24,
  rtx5090: 32,
};

export function gpuMemoryGb(
  machine: Pick<ProviderStockMachine, "gpu_type" | "gpu_memory_gb">,
): number | undefined {
  const reported = Number(machine.gpu_memory_gb);
  if (Number.isFinite(reported) && reported > 0) return reported;
  return KNOWN_VRAM_GB[gpuKey(machine.gpu_type)];
}

export interface CapacityAlternativesInput {
  vm: Pick<
    ComputeVmRow,
    | "provider"
    | "region"
    | "machine_type"
    | "gpu_type"
    | "gpu_count"
    | "cpu"
    | "ram_gb"
  >;
  machines: ProviderStockMachine[];
  /** the VM may move to another provider or region (cloud /home) */
  anywhere: boolean;
  limit?: number;
}

/** In-stock machines that could replace the VM's: same provider and region
 * first, then the same GPU, then more VRAM. Pure. */
export function capacityAlternatives({
  vm,
  machines,
  anywhere,
  limit = 3,
}: CapacityAlternativesInput): ProviderStockMachine[] {
  const gpuCount = Number(vm.gpu_count ?? 0);
  const ownGpu = gpuKey(vm.gpu_type);
  const own = machines.find(
    (m) =>
      m.provider === vm.provider &&
      m.region === vm.region &&
      m.machine_type === vm.machine_type,
  );
  const ownVram =
    (own ? gpuMemoryGb(own) : undefined) ??
    gpuMemoryGb({ gpu_type: vm.gpu_type ?? null });
  const sameGpu = (m: ProviderStockMachine) => gpuKey(m.gpu_type) === ownGpu;
  const local = (m: ProviderStockMachine) =>
    m.provider === vm.provider && m.region === vm.region;
  const fits = (m: ProviderStockMachine) => {
    if (gpuCount > 0) {
      if (Number(m.gpu_count) !== gpuCount || !m.gpu_type) return false;
      if (sameGpu(m)) return true;
      const vram = gpuMemoryGb(m);
      return ownVram != null && vram != null && vram >= ownVram;
    }
    return (
      Number(m.gpu_count) === 0 &&
      Number(m.cpu) >= Number(vm.cpu ?? 0) &&
      Number(m.ram_gb) >= Number(vm.ram_gb ?? 0)
    );
  };
  const seen = new Set<string>();
  return machines
    .filter((m) => m.in_stock)
    .filter((m) => !(local(m) && m.machine_type === vm.machine_type))
    .filter((m) => anywhere || local(m))
    .filter(fits)
    .sort(
      (a, b) =>
        Number(local(b)) - Number(local(a)) ||
        Number(sameGpu(b)) - Number(sameGpu(a)) ||
        (gpuMemoryGb(b) ?? 0) - (gpuMemoryGb(a) ?? 0) ||
        Number(a.cpu) - Number(b.cpu) ||
        a.machine_type.localeCompare(b.machine_type),
    )
    .filter((m) => {
      const key = `${m.provider}\0${m.region}\0${m.machine_type}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, limit);
}

/** "Hyperstack CANADA-1 n3-L40x1 (1× L40, 48 GB)" */
export function describeStockMachine(m: ProviderStockMachine): string {
  const label = MANAGED_COMPUTE_PROVIDER_CAPABILITIES[m.provider]?.label;
  const vram = gpuMemoryGb(m);
  const hardware = m.gpu_type
    ? `${m.gpu_count}× ${m.gpu_type}${vram ? `, ${vram} GB` : ""}`
    : `${m.cpu} vCPU, ${m.ram_gb} GB RAM`;
  return `${label ?? m.provider} ${m.region} ${m.machine_type} (${hardware})`;
}

/** The sentence a no-capacity error ends with, e.g. "In stock now:
 * Hyperstack CANADA-1 n3-L40x1 (1× L40, 48 GB)." Empty when nothing fits. */
export function capacitySuggestionText(
  alternatives: ProviderStockMachine[],
): string {
  if (!alternatives.length) return "";
  return `In stock now: ${alternatives.map(describeStockMachine).join("; ")}.`;
}

async function listAllStockMachines(): Promise<ProviderStockMachine[]> {
  const lists = await Promise.all(
    listComputeProviderAdapters().map(async (adapter) => {
      if (!adapter.listStockMachines) return [];
      try {
        return (await adapter.listStockMachines()) ?? [];
      } catch (err) {
        logger.debug("no stock list for capacity suggestions", {
          provider: adapter.id,
          err: `${err}`,
        });
        return [];
      }
    }),
  );
  return lists.flat();
}

/** capacitySuggestionText for a VM, from the providers' catalogs; "" when
 * nothing fits or the catalogs can't be read in time. Never throws. */
export async function capacitySuggestionFor(
  vm: CapacityAlternativesInput["vm"],
  opts: { anywhere: boolean },
): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const machines = await Promise.race([
      listAllStockMachines(),
      new Promise<ProviderStockMachine[]>((resolve) => {
        timer = setTimeout(() => resolve([]), CAPACITY_SUGGESTION_TIMEOUT_MS);
      }),
    ]);
    return capacitySuggestionText(
      capacityAlternatives({ vm, machines, anywhere: opts.anywhere }),
    );
  } catch (err) {
    logger.debug("capacity suggestion failed", { err: `${err}` });
    return "";
  } finally {
    if (timer) clearTimeout(timer);
  }
}
