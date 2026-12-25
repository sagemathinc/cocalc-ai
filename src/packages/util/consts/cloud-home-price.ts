/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The price of a managed VM's cloud /home storage. It is the site setting
// managed_vm_home_usd_per_gb_month, and nothing else: the hub reads it with
// getCloudHomeUsdPerGbMonth (server/compute/cloud-home/storage-price.ts), and a
// client must get it from the hub. There is no default: until an admin sets it, there
// is no price, and nothing is billed.

import { moneyToDbString, toDecimal } from "../money";

/** As storage is sold: 1 GB is 10^9 bytes. */
export const CLOUD_HOME_GB = 1e9;

/** As for provider disks. */
export const HOURS_PER_MONTH = 730;

/** Dollars, above 0, with at most 6 decimals. */
export function isCloudHomePrice(value: unknown): boolean {
  const text = `${value ?? ""}`.trim();
  return /^(\d{1,4}|\d{0,4}\.\d{1,6})$/.test(text) && Number(text) > 0;
}

/** The price that a value of the setting means. Undefined: no price, because it is
 * empty or isn't valid. */
export function cloudHomePriceFromSetting(value: unknown): string | undefined {
  return isCloudHomePrice(value) ? `${value}`.trim() : undefined;
}

/** To show, in dollars and cents: at least a cent, as what is stored isn't free. */
export function cloudHomeUsdPerMonth(
  bytes: number,
  usd_per_gb_month: string,
): string {
  const usd = toDecimal(usd_per_gb_month).mul(bytes).div(CLOUD_HOME_GB);
  return usd.gt(0) && usd.lt(0.01) ? "0.01" : usd.toFixed(2);
}

export function cloudHomeUsdPerHour(
  bytes: number,
  usd_per_gb_month: string,
): string {
  return moneyToDbString(
    toDecimal(usd_per_gb_month)
      .mul(bytes)
      .div(CLOUD_HOME_GB)
      .div(HOURS_PER_MONTH),
  );
}
