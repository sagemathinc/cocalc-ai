/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import {
  CLOUD_HOME_STORAGE_USD_PER_GB_MONTH,
  cloudHomeStorageMonthlyUsd,
  formatStorageMonthly,
  formatStoredBytes,
} from "./compute-cloud-home";

describe("cloud /home storage pricing", () => {
  it("is $0.05 per GB per month", () => {
    expect(CLOUD_HOME_STORAGE_USD_PER_GB_MONTH).toBe(0.05);
    expect(cloudHomeStorageMonthlyUsd(10e9)).toBeCloseTo(0.5, 10);
    expect(cloudHomeStorageMonthlyUsd(-5)).toBe(0);
  });
  it("formats sizes and monthly costs", () => {
    expect(formatStoredBytes(34e9)).toBe("34 GB");
    expect(formatStoredBytes(2.5e9)).toBe("2.5 GB");
    expect(formatStoredBytes(66e6)).toBe("66 MB");
    expect(formatStoredBytes(10)).toBe("1 KB");
    expect(formatStorageMonthly(34e9)).toBe("$1.70/month");
    expect(formatStorageMonthly(66e6)).toBe("under $0.01/month");
  });
});
