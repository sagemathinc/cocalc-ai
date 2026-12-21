/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Hyperstack prices from its pricebook (pure).
//
// Checked live on Dec 12 2026: Hyperstack prices a CPU-only flavor as
//   vCPU (cpu-only-flavors) x cpu + RAM (cpu-only-flavors) x ram
//   + hypervisor-local-storage (cpu-only-flavors) x disk,
// a GPU flavor as its GPU model's price x GPU count (vCPU, RAM and local
// storage are free there), a public IP separately, and a volume as
// Cloud-SSD x GB.
//
// Customer prices start from the LIST price (`original_value`), never from
// the pricebook's `value` (design v2): `value` can differ per account and
// change; the list price is what Hyperstack publishes. A flavor without a
// price entry for its GPU is unpriced, and so not offered.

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

const DECIMAL = /^[0-9]+(\.[0-9]+)?([eE][-+]?[0-9]+)?$/;
const PRICEBOOK_TIME =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|([+-])(\d{2}):?(\d{2}))?$/;

/** A rate: a finite decimal (or a finite number), never blank or null as 0,
 * never too large to represent, and never a nonzero figure that underflows
 * to 0 ("0E-9" is a real 0). */
function parseRate(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) && value >= 0 ? value : undefined;
  }
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (!DECIMAL.test(text)) return undefined;
  const rate = Number(text);
  if (!Number.isFinite(rate)) return undefined;
  if (rate === 0 && /[1-9]/.test(text.split(/[eE]/)[0])) return undefined;
  return rate;
}

/** A pricebook time in ms: absent (null or undefined) is null; anything
 * else that isn't a valid calendar time is "invalid" (a blank string, or
 * 2026-02-30, which Date.parse would move to March 2). The pricebook's
 * times carry no zone and are UTC, whatever the hub's zone. */
export function parsePricebookTime(
  value: string | null | undefined,
): number | null | "invalid" {
  if (value == null) return null;
  if (typeof value !== "string") return "invalid";
  const m = PRICEBOOK_TIME.exec(value.trim());
  if (!m) return "invalid";
  const [year, month, day, hour, minute] = [1, 2, 3, 4, 5].map((i) =>
    Number(m[i]),
  );
  const second = Number(m[6] ?? 0);
  const ms = Number(`0.${m[7] ?? "0"}`) * 1000;
  const days = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > days ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return "invalid";
  }
  let offset = 0;
  if (m[9]) {
    const [oh, om] = [Number(m[10]), Number(m[11])];
    // (UTC offsets run from -14:00 to +14:00)
    if (om > 59 || oh * 60 + om > 14 * 60) return "invalid";
    offset = (m[9] === "-" ? -1 : 1) * (oh * 60 + om) * 60_000;
  }
  return Date.UTC(year, month - 1, day, hour, minute, second, ms) - offset;
}

/** Hourly USD per unit by price name, from the entries active at `now`.
 * A name is left out (so whatever needs it is unpriced, and not offered or
 * billed) when any of its entries has malformed or reversed bounds, an
 * active entry has no valid rate, or two active entries disagree. */
export function hyperstackPriceIndex(
  entries: HyperstackPriceEntry[],
  basis: HyperstackPriceBasis = "original_value",
  now = Date.now(),
): Map<string, number> {
  const index = new Map<string, number>();
  const refused = new Set<string>();
  for (const entry of entries ?? []) {
    const name = entry?.name;
    if (!name) continue;
    const start = parsePricebookTime(entry.start_time);
    const end = parsePricebookTime(entry.end_time);
    if (
      start === "invalid" ||
      end === "invalid" ||
      (start != null && end != null && end <= start)
    ) {
      refused.add(name);
      continue;
    }
    if (start != null && start > now) continue;
    if (end != null && end <= now) continue;
    const price = parseRate(entry[basis]);
    const prior = index.get(name);
    if (price == null || (prior != null && prior !== price)) {
      refused.add(name);
      continue;
    }
    index.set(name, price);
  }
  for (const name of refused) index.delete(name);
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
  if (publicIp == null || !(publicIp > 0)) return undefined;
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
  if (!Number.isFinite(instance + publicIp)) return undefined;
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
  if (rate == null || !(rate > 0) || !Number.isFinite(sizeGb) || sizeGb <= 0) {
    return undefined;
  }
  const price = rate * sizeGb;
  return Number.isFinite(price) ? price : undefined;
}
