/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The price of a managed VM's cloud /home storage. It is the site setting
// managed_vm_home_usd_per_gb_month, and nothing else: the hub reads it with
// getCloudHomeUsdPerGbMonth (server/compute/cloud-home/storage-price.ts), and a
// client must get it from the hub. The default here is only for that setting.

import { moneyToDbString, toDecimal } from "../money";

export const DEFAULT_CLOUD_HOME_USD_PER_GB_MONTH = "0.05";

/** As storage is sold: 1 GB is 10^9 bytes. */
export const CLOUD_HOME_GB = 1e9;

/** As for provider disks. */
const HOURS_PER_MONTH = 730;

/** Dollars, above 0, with at most 6 decimals. */
export function isCloudHomePrice(value: unknown): boolean {
  const text = `${value ?? ""}`.trim();
  return /^(\d{1,4}|\d{0,4}\.\d{1,6})$/.test(text) && Number(text) > 0;
}

/** The price that a value of the setting means: the default if it isn't valid, and
 * never 0. */
export function cloudHomePriceFromSetting(value: unknown): string {
  return isCloudHomePrice(value)
    ? `${value}`.trim()
    : DEFAULT_CLOUD_HOME_USD_PER_GB_MONTH;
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
