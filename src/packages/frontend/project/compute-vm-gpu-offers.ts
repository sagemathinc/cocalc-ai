/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The GPU machines a new VM can use right now, across every provider the
// create dialog lists under "GPU" (capabilities.createDialogGroup), with what
// a person chooses by: GPU memory, location, typical startup time and price.
// No provider is named here: each adapter describes its own placements.

import type { ComputeCatalog } from "@cocalc/conat/hub/api/compute";
import type { ProviderSelection } from "@cocalc/frontend/hosts/providers/registry";
import type { ManagedComputeProviderId } from "@cocalc/util/compute-vm-providers";
import { mapCloudRegionToR2Region, type R2Region } from "@cocalc/util/consts";
import { getComputeVmProviderUi } from "./compute-vm-providers";
import type {
  ComputeVmAvailability,
  ComputeVmPlacement,
} from "./compute-vm-providers/types";

export interface GpuOffer extends ComputeVmPlacement {
  provider: ManagedComputeProviderId;
  providerLabel: string;
  /** the Cloudflare region the machine is in (the regions used for every
   * location in CoCalc) */
  area: R2Region;
  /** Typical minutes from a start until the VM is usable. */
  typicalStartMinutes?: number;
}

export interface GpuOfferFilters {
  /** Smallest acceptable memory per GPU in GB. */
  minGpuMemoryGb?: number;
  area?: R2Region;
  maxStartMinutes?: number;
  maxHourlyUsd?: number;
}

export type GpuOfferSort = "price" | "memory" | "start";

/** Restoring /home from cloud storage at start: about this many GB per
 * minute when the VM is in the storage's region, and fewer from another
 * region. A new VM's /home is empty. */
export const CLOUD_HOME_RESTORE_GB_PER_MINUTE = { near: 6, far: 2 } as const;

/** Typical minutes until a VM is usable: the provider's own start time plus
 * restoring a cloud /home of homeGb (0 for a new VM) from storage in
 * storageArea. */
export function typicalStartMinutes(opts: {
  expectedStartMs?: number;
  homeGb?: number;
  area?: R2Region;
  storageArea?: R2Region;
}): number | undefined {
  if (opts.expectedStartMs == null) return undefined;
  const boot = opts.expectedStartMs / 60_000;
  const gb = Math.max(0, opts.homeGb ?? 0);
  const rate =
    opts.storageArea == null || opts.storageArea === opts.area
      ? CLOUD_HOME_RESTORE_GB_PER_MINUTE.near
      : CLOUD_HOME_RESTORE_GB_PER_MINUTE.far;
  return Math.max(1, Math.round(boot + gb / rate));
}

/** Every GPU machine a new VM can use now, on the "gpu" providers this site
 * offers. */
export function gpuOffers(
  catalog: ComputeCatalog | undefined,
  opts: { homeGb?: number; storageArea?: R2Region } = {},
): GpuOffer[] {
  if (!catalog) return [];
  const offers: GpuOffer[] = [];
  for (const provider of catalog.providers ?? []) {
    let ui;
    try {
      ui = getComputeVmProviderUi(provider);
    } catch {
      continue; // a provider this frontend doesn't know
    }
    if (ui.capabilities.createDialogGroup !== "gpu") continue;
    const hostCatalog = catalog.provider_catalogs?.[provider];
    if (!hostCatalog) continue;
    // (on-demand Linux machines: the price shown is what a start costs)
    const selection: ProviderSelection = {
      operating_system: "linux",
      pricing_model: "on_demand",
    };
    for (const placement of ui.listPlacements(hostCatalog, selection)) {
      if (!(placement.gpuCount > 0)) continue;
      const area = mapCloudRegionToR2Region(placement.region);
      offers.push({
        ...placement,
        provider,
        providerLabel: ui.label,
        area,
        typicalStartMinutes: typicalStartMinutes({
          expectedStartMs: ui.expectedStartMs,
          homeGb: opts.homeGb,
          area,
          storageArea: opts.storageArea,
        }),
      });
    }
  }
  return offers;
}

const AVAILABILITY_RANK: Record<ComputeVmAvailability, number> = {
  high: 0,
  medium: 1,
  low: 2,
  unknown: 3,
};

/** Total GPU memory of an offer, when known. */
export function offerGpuMemoryGb(offer: GpuOffer): number | undefined {
  return offer.gpuMemoryGb == null
    ? undefined
    : offer.gpuMemoryGb * offer.gpuCount;
}

/** The offers that pass the filters, sorted: by price (cheapest first), by
 * GPU memory (most first) or by startup time (fastest first); ties go to the
 * likelier available, then the cheaper. Offers without a price are last. */
export function filterGpuOffers(
  offers: readonly GpuOffer[],
  filters: GpuOfferFilters,
  sort: GpuOfferSort = "price",
): GpuOffer[] {
  const price = (o: GpuOffer) => o.hourlyUsd ?? Number.POSITIVE_INFINITY;
  const start = (o: GpuOffer) =>
    o.typicalStartMinutes ?? Number.POSITIVE_INFINITY;
  const memory = (o: GpuOffer) => offerGpuMemoryGb(o) ?? 0;
  return offers
    .filter(
      (o) =>
        (filters.minGpuMemoryGb == null ||
          (o.gpuMemoryGb ?? 0) >= filters.minGpuMemoryGb) &&
        (filters.area == null || o.area === filters.area) &&
        (filters.maxStartMinutes == null ||
          start(o) <= filters.maxStartMinutes) &&
        (filters.maxHourlyUsd == null || price(o) <= filters.maxHourlyUsd),
    )
    .sort((a, b) => {
      const primary =
        sort === "memory"
          ? memory(b) - memory(a)
          : sort === "start"
            ? start(a) - start(b)
            : price(a) - price(b);
      if (primary !== 0 && Number.isFinite(primary)) return primary;
      const avail =
        AVAILABILITY_RANK[a.availability ?? "unknown"] -
        AVAILABILITY_RANK[b.availability ?? "unknown"];
      if (avail !== 0) return avail;
      const cheaper = price(a) - price(b);
      return Number.isFinite(cheaper) ? cheaper : 0;
    });
}

/** "2× L40S" */
export function offerGpuLabel(offer: GpuOffer): string {
  const model = `${offer.gpuLabel ?? "GPU"}`
    .replace(/^NVIDIA®?\s*/i, "")
    .replace(/[®™]/g, "")
    .trim();
  return offer.gpuCount > 1 ? `${offer.gpuCount}× ${model}` : model;
}
