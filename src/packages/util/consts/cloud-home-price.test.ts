/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { EXTRAS } from "../db-schema/site-settings-extras";
import {
  cloudHomePriceFromSetting,
  cloudHomeUsdPerHour,
  cloudHomeUsdPerMonth,
  isCloudHomePrice,
} from "./cloud-home-price";

const { valid, to_val } = EXTRAS.managed_vm_home_usd_per_gb_month;

test("the price is what the setting says, exactly", () => {
  for (const [value, price] of [
    ["0.05", "0.05"],
    [" 0.035 ", "0.035"],
    [".1", ".1"],
    ["1", "1"],
    [0.07, "0.07"],
    ["0.000001", "0.000001"],
  ]) {
    expect(cloudHomePriceFromSetting(value)).toBe(price);
    expect((valid as typeof isCloudHomePrice)(value)).toBe(true);
  }
  // (the hub gets what the admin typed)
  expect(to_val).toBeUndefined();
});

test("an empty or invalid setting is no price: there is no default, and no 0", () => {
  expect(EXTRAS.managed_vm_home_usd_per_gb_month.default).toBe("");
  // (it may be left empty)
  for (const value of [undefined, null, "", " "]) {
    expect(cloudHomePriceFromSetting(value)).toBeUndefined();
    expect((valid as typeof isCloudHomePrice)(value)).toBe(true);
  }
  for (const value of [
    "0",
    "0.00",
    "-1",
    "0.0000001",
    "1e-3",
    "NaN",
    "Infinity",
    NaN,
    "free",
    "$0.05",
    "0,05",
    "0.05 USD",
    "0.0.5",
    ".",
    "99999",
    {},
  ]) {
    expect(cloudHomePriceFromSetting(value)).toBeUndefined();
    expect((valid as typeof isCloudHomePrice)(value)).toBe(false);
  }
});

test("1 GB is 10^9 bytes, a month is 730 hours", () => {
  expect(Number(cloudHomeUsdPerHour(1e9, "7.3"))).toBe(0.01);
  // 200 GB for a month at 5 cents: $10
  expect(Number(cloudHomeUsdPerHour(200e9, "0.05")) * 730).toBeCloseTo(10, 6);
  expect(Number(cloudHomeUsdPerHour(0, "0.05"))).toBe(0);
});

it("shows a month's price in cents, and never as free", () => {
  expect(cloudHomeUsdPerMonth(12.5e9, "0.05")).toBe("0.63");
  expect(cloudHomeUsdPerMonth(1, "0.05")).toBe("0.01");
  expect(cloudHomeUsdPerMonth(0, "0.05")).toBe("0.00");
});
