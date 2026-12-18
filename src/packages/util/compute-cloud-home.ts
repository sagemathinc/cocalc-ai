/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Cloud /home storage pricing (William, Dec 18 2026): $0.05 per GB per
// month, metered as each day's maximum stored size (history included); no
// free allowance; course funding covers it; kept /home (VM deleted, /home
// kept) is charged to its owner, until the owner deletes it. No minimum
// charge (William, Dec 18 2026: "yes, definitely drop that"): without the
// R2 lock, a deleted volume's storage is gone after one cleanup pass.

export const CLOUD_HOME_STORAGE_USD_PER_GB_MONTH = 0.05;

/** The price as the owner reads it, wherever storage is chosen or kept. */
export const CLOUD_HOME_STORAGE_PRICE_TEXT =
  "$0.05 per GB per month, on each day's largest stored size";

/** The monthly storage cost of this many bytes. */
export function cloudHomeStorageMonthlyUsd(bytes: number): number {
  return (Math.max(0, bytes) / 1e9) * CLOUD_HOME_STORAGE_USD_PER_GB_MONTH;
}

/** "1.2 GB", "340 MB" */
export function formatStoredBytes(bytes: number): string {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(bytes >= 1e10 ? 0 : 1)} GB`;
  if (bytes >= 1e6) return `${Math.round(bytes / 1e6)} MB`;
  return `${Math.max(1, Math.round(bytes / 1e3))} KB`;
}

/** "$0.06/month"; below a cent, "under $0.01/month" */
export function formatStorageMonthly(bytes: number): string {
  const usd = cloudHomeStorageMonthlyUsd(bytes);
  return usd < 0.01 ? "under $0.01/month" : `$${usd.toFixed(2)}/month`;
}
