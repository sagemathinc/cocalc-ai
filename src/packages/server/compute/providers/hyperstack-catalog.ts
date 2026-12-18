/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The Hyperstack machines CoCalc offers as managed VMs: every flavor in every
// region that the pricebook can price (William, Dec 11 2026: "any Hyperstack
// flavor in any region, showing the available counts"), read with the site's
// API key and cached briefly. The selection itself is pure and tested.

import { createHash } from "node:crypto";
import {
  getFlavors,
  getImages,
  getPricebook,
  getStocks,
} from "@cocalc/cloud/hyperstack/client";
import { setHyperstackConfig } from "@cocalc/cloud/hyperstack/config";
import { getServerSettings } from "@cocalc/database/settings/server-settings";
import type {
  FlavorRegionData,
  Image,
  Price,
  Stock,
} from "@cocalc/util/compute/cloud/hyperstack/api-types";
import {
  hyperstackFlavorPrice,
  hyperstackPriceIndex,
  type HyperstackPriceBasis,
} from "./hyperstack-pricing";

export const HYPERSTACK_CATALOG_CACHE_MS = 10 * 60_000;
/** Managed VMs need at least this much memory (as on GCP and Nebius). */
export const HYPERSTACK_MIN_RAM_GB = 8;

export interface HyperstackCatalogData {
  flavors: FlavorRegionData[];
  stocks: Stock[];
  images: Image[];
  prices: Price[];
}

export interface HyperstackMachine {
  name: string;
  region: string;
  cpu: number;
  ram_gb: number;
  /** the root disk, fixed by the flavor */
  disk_gb: number;
  /** extra local disk, lost on every stop */
  ephemeral_gb: number;
  gpu_type: string | null;
  gpu_count: number;
  /** Hyperstack's stock bucket for the GPU model ("10+", "0", ...), or
   * "available"/"0" for CPU flavors */
  stock: string;
  in_stock: boolean;
  /** list price, before the site surcharge */
  usd_per_hour: number;
  instance_usd_per_hour: number;
  public_ip_usd_per_hour: number;
}

export async function getHyperstackComputeSettings(): Promise<{
  apiKey?: string;
  enabled: boolean;
}> {
  const settings: any = await getServerSettings();
  const apiKey = `${settings.hyperstack_api_key ?? ""}`.trim() || undefined;
  return { apiKey, enabled: settings.compute_vm_hyperstack_enabled === true };
}

let cache:
  | { key: string; at: number; data: Promise<HyperstackCatalogData> }
  | undefined;

/** Flavors, stocks, images and prices, cached per API key. */
export async function loadHyperstackCatalogData(
  apiKey: string,
  now = Date.now(),
  opts: { fresh?: boolean } = {},
): Promise<HyperstackCatalogData> {
  const key = createHash("sha256").update(apiKey).digest("hex");
  if (
    !opts.fresh &&
    cache &&
    cache.key === key &&
    now - cache.at < HYPERSTACK_CATALOG_CACHE_MS
  ) {
    return await cache.data;
  }
  setHyperstackConfig({ apiKey });
  const data = Promise.all([
    getFlavors(false),
    getStocks(false),
    getImages(false),
    getPricebook(false),
  ]).then(([flavors, stocks, images, prices]) => ({
    flavors: flavors ?? [],
    stocks: stocks ?? [],
    images: images ?? [],
    prices: prices ?? [],
  }));
  cache = { key, at: now, data };
  try {
    return await data;
  } catch (err) {
    if (cache?.data === data) cache = undefined;
    throw err;
  }
}

export function resetHyperstackCatalogCacheForTesting(): void {
  cache = undefined;
}

function gpuStock(
  stocks: Stock[],
  region: string,
  model: string,
): string | undefined {
  const entry = stocks.find((s) => s.region === region);
  const found = entry?.models?.find((m: any) => m?.model === model) as any;
  return found?.available != null ? `${found.available}` : undefined;
}

/** The machines CoCalc offers: priced (list price), at least
 * HYPERSTACK_MIN_RAM_GB of memory, and not a spot flavor (no spot in the
 * first version). Sorted by region, then GPU count, then price. */
export function hyperstackMachines(
  data: HyperstackCatalogData,
  opts: { basis?: HyperstackPriceBasis; now?: number } = {},
): HyperstackMachine[] {
  const prices = hyperstackPriceIndex(
    data.prices as any,
    opts.basis ?? "original_value",
    opts.now,
  );
  const machines: HyperstackMachine[] = [];
  for (const group of data.flavors ?? []) {
    for (const flavor of group.flavors ?? []) {
      const region = `${(flavor as any).region_name ?? group.region_name ?? ""}`;
      if (!region || !flavor.name || flavor.name.endsWith("-spot")) continue;
      if (Number(flavor.ram) < HYPERSTACK_MIN_RAM_GB) continue;
      const gpuCount = Number(flavor.gpu_count ?? 0);
      const gpuType = gpuCount > 0 ? `${flavor.gpu ?? ""}` || null : null;
      const price = hyperstackFlavorPrice(
        {
          name: flavor.name,
          cpu: Number(flavor.cpu),
          ram: Number(flavor.ram),
          disk: Number(flavor.disk),
          gpu: gpuType,
          gpu_count: gpuCount,
        },
        prices,
      );
      if (!price) continue;
      const stockAvailable = (flavor as any).stock_available !== false;
      const stock =
        gpuType != null
          ? (gpuStock(data.stocks ?? [], region, gpuType) ??
            (stockAvailable ? "available" : "0"))
          : stockAvailable
            ? "available"
            : "0";
      machines.push({
        name: flavor.name,
        region,
        cpu: Number(flavor.cpu),
        ram_gb: Number(flavor.ram),
        disk_gb: Number(flavor.disk),
        ephemeral_gb: Number((flavor as any).ephemeral ?? 0),
        gpu_type: gpuType,
        gpu_count: gpuCount,
        stock,
        in_stock: stockAvailable && stock !== "0",
        usd_per_hour: price.total_usd_per_hour,
        instance_usd_per_hour: price.instance_usd_per_hour,
        public_ip_usd_per_hour: price.public_ip_usd_per_hour,
      });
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

/** The offered machines for the configured site, or undefined when
 * Hyperstack VMs are off or not configured. fresh: read stock now (a start
 * checks it), not from the cache, which it then refreshes. */
export async function loadHyperstackMachines(
  opts: { fresh?: boolean } = {},
): Promise<HyperstackMachine[] | undefined> {
  const { apiKey, enabled } = await getHyperstackComputeSettings();
  if (!apiKey || !enabled) return undefined;
  return hyperstackMachines(
    await loadHyperstackCatalogData(apiKey, Date.now(), opts),
  );
}

/** The list-price index for quotes. */
export async function loadHyperstackPriceIndex(): Promise<
  Map<string, number> | undefined
> {
  const { apiKey } = await getHyperstackComputeSettings();
  if (!apiKey) return undefined;
  return hyperstackPriceIndex(
    (await loadHyperstackCatalogData(apiKey)).prices as any,
    "original_value",
  );
}

/** The catalog a client sees: regions, and the offered machines with the
 * customer price (list price plus the site surcharge). */
export function hyperstackHostCatalog(
  machines: HyperstackMachine[],
  surchargeFraction: number,
  /** list price of a network (Cloud-SSD) volume per GB-hour, if known */
  volumeUsdPerGbHour?: number,
): {
  provider: string;
  entries: { kind: string; scope: string; payload: any }[];
} {
  const factor = 1 + Math.max(0, surchargeFraction || 0);
  return {
    provider: "hyperstack",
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
      // the /home volume price, so dialogs can quote it (a stopped VM costs
      // only its volume)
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

/** The machines in a catalog built by hyperstackHostCatalog. */
export function hyperstackCatalogMachines(catalog: {
  entries: { kind: string; scope: string; payload: any }[];
}): HyperstackMachine[] {
  const payload = catalog.entries.find(
    (e) => e.kind === "machines" && e.scope === "global",
  )?.payload;
  return Array.isArray(payload) ? payload : [];
}

/** A raw flavor by name and region (any flavor, offered or not), or
 * undefined. */
export async function findHyperstackFlavor(
  name: string,
  region: string,
): Promise<
  | {
      name: string;
      cpu: number;
      ram: number;
      disk: number;
      gpu?: string;
      gpu_count?: number;
    }
  | undefined
> {
  const { apiKey } = await getHyperstackComputeSettings();
  if (!apiKey) return undefined;
  const data = await loadHyperstackCatalogData(apiKey);
  for (const group of data.flavors ?? []) {
    for (const flavor of group.flavors ?? []) {
      const flavorRegion = `${(flavor as any).region_name ?? group.region_name ?? ""}`;
      if (flavor.name === name && flavorRegion === region) return flavor as any;
    }
  }
  return undefined;
}
