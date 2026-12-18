/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/** Work-key prefixes only the system writes. A caller's idempotency key may
 * not look like one: e.g. a deletion keyed like a legacy system deletion
 * would be treated as one (and turned into a stop). */
export const RESERVED_SYSTEM_KEY_PREFIXES = [
  "expire:",
  "billing-delete:",
  "course-delete:",
  "billing-delete-volume:",
  "course-volume-delete:",
  "legacy-revert:",
  "legacy-revert-volume:",
  // (owner notices classify work by these too: funding/resource-notices.ts)
  "course-",
  "volume-funding-stop:",
  "spot-price-stop:",
  "account-delete:",
  "lease-expired-stop:",
  "lease-expired-stop-retry:",
  "billing-stop:",
] as const;

export function isReservedSystemKey(key: string): boolean {
  return RESERVED_SYSTEM_KEY_PREFIXES.some((p) => key.startsWith(p));
}
