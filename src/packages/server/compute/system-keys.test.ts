/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { isReservedSystemKey } from "./system-keys";
import {
  BILLING_STOP_KEY,
  LEASE_EXPIRED_STOP_KEY,
  LEASE_EXPIRED_STOP_RETRY_KEY,
  LEGACY_SYSTEM_VOLUME_DELETE_KEYS,
  isLegacySystemDeleteKey,
} from "./db";

describe("system work keys", () => {
  it("every key the system writes is reserved, so no caller can send one", () => {
    for (const key of [
      "expire:x",
      "billing-delete:x:y",
      "course-delete:x:e",
      `${LEASE_EXPIRED_STOP_KEY}x:2026`,
      `${LEASE_EXPIRED_STOP_RETRY_KEY}x:1`,
      `${BILLING_STOP_KEY}x:2026`,
      ...LEGACY_SYSTEM_VOLUME_DELETE_KEYS.map((p) => `${p}x`),
      "legacy-revert:x",
      "legacy-revert-volume:x",
      "course-stop:x:e",
      "course-x",
      "volume-funding-stop:x:e",
      "spot-price-stop:x:1:t",
      "account-delete:x",
    ]) {
      expect(isReservedSystemKey(key)).toBe(true);
    }
    // in particular every key a legacy system deletion is recognized by
    for (const key of ["expire:x", "billing-delete:x:y", "course-delete:x:e"]) {
      expect(isLegacySystemDeleteKey(key)).toBe(true);
    }
  });

  it("(control) an ordinary key is not", () => {
    for (const key of ["del-1", "4b1f0c6e-expire:", "set-ttl:expire"]) {
      expect(isReservedSystemKey(key)).toBe(false);
    }
  });
});
