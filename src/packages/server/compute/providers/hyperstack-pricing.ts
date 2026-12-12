/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Hyperstack prices from its pricebook (pure; tested with live numbers).
//
// Checked live on Dec 12 2026: Hyperstack bills a CPU-only flavor as
//   vCPU (cpu-only-flavors) x cpu + RAM (cpu-only-flavors) x ram
//   + hypervisor-local-storage (cpu-only-flavors) x disk
// (n1-cpu-small: 4 x 0.0215 + 4 x 0.025 + 100 x 0.000483871 = 0.2344/h, with
// the pricebook's discounted `value`), a GPU flavor as its GPU model's price
// x GPU count (vCPU, RAM and local storage are free there), a public IP
// separately, and a volume as Cloud-SSD x GB.
//
// Customer prices start from the LIST price (`original_value`), not this
// account's discount (design v2): a discount can end, the list price is what
// Hyperstack publishes. A flavor without a price entry for its GPU is
// unpriced, and so not offered.

export interface HyperstackPriceEntry {
  name: string;
  value?: string | number | null;
  original_value?: string | number | null;
  start_time?: string | null;
  end_time?: string | null;
}

export interface HyperstackFlavorForPricing {
  name: string;
  cpu: number;
  ram: number;
  disk: number;
  gpu?: string | null;
  gpu_count?: number | null;
}

export type HyperstackPriceBasis = "original_value" | "value";

const CPU_ONLY_VCPU = "vCPU (cpu-only-flavors)";
const CPU_ONLY_RAM = "RAM (cpu-only-flavors)";
const CPU_ONLY_LOCAL_STORAGE = "hypervisor-local-storage (cpu-only-flavors)";
const PUBLIC_IP = "PublicIP";
const VOLUME = "Cloud-SSD";

/** Hourly USD per unit by price name, from the entries active at `now`. */
export function hyperstackPriceIndex(
  entries: HyperstackPriceEntry[],
  basis: HyperstackPriceBasis = "original_value",
  now = Date.now(),
): Map<string, number> {
  const index = new Map<string, number>();
  for (const entry of entries ?? []) {
    const start = Date.parse(`${entry.start_time ?? ""}`);
    const end = Date.parse(`${entry.end_time ?? ""}`);
    if (Number.isFinite(start) && start > now) continue;
    if (Number.isFinite(end) && end <= now) continue;
    const price = Number(entry[basis]);
    if (!entry.name || !Number.isFinite(price) || price < 0) continue;
    index.set(entry.name, price);
  }
  return index;
}

export interface HyperstackFlavorPrice {
  /** the instance itself: GPUs, or vCPU + RAM + local disk */
  instance_usd_per_hour: number;
  /** the public IPv4 address billed with it */
  public_ip_usd_per_hour: number;
  total_usd_per_hour: number;
}

/** A flavor's hourly price, or undefined when the pricebook can't price it. */
export function hyperstackFlavorPrice(
  flavor: HyperstackFlavorForPricing,
  prices: Map<string, number>,
): HyperstackFlavorPrice | undefined {
  const publicIp = prices.get(PUBLIC_IP);
  if (publicIp == null) return undefined;
  const gpuCount = Number(flavor.gpu_count ?? 0);
  let instance: number | undefined;
  if (gpuCount > 0) {
    const gpu = prices.get(`${flavor.gpu ?? ""}`);
    if (gpu == null || gpu <= 0) return undefined;
    instance = gpu * gpuCount;
  } else {
    const vcpu = prices.get(CPU_ONLY_VCPU);
    const ram = prices.get(CPU_ONLY_RAM);
    const disk = prices.get(CPU_ONLY_LOCAL_STORAGE);
    if (vcpu == null || ram == null || disk == null) return undefined;
    instance =
      vcpu * Number(flavor.cpu) +
      ram * Number(flavor.ram) +
      disk * Number(flavor.disk);
  }
  if (!Number.isFinite(instance) || instance <= 0) return undefined;
  return {
    instance_usd_per_hour: instance,
    public_ip_usd_per_hour: publicIp,
    total_usd_per_hour: instance + publicIp,
  };
}

/** A network (Cloud-SSD) volume's hourly price, or undefined. */
export function hyperstackVolumeUsdPerHour(
  sizeGb: number,
  prices: Map<string, number>,
): number | undefined {
  const rate = prices.get(VOLUME);
  if (rate == null || !Number.isFinite(sizeGb) || sizeGb <= 0) return undefined;
  return rate * sizeGb;
}
