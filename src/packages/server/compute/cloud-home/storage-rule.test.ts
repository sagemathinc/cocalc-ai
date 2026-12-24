/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { billedSize, DAY_MS, dayOf } from "./storage-rule";

const GB = 1e9;
const day = (date: string) => dayOf(new Date(date));
const D = day("2026-12-10");

test("days are UTC", () => {
  expect(day("2026-12-10T23:59:59.999Z")).toBe(D);
  expect(day("2026-12-11T00:00:00.000Z")).toBe(D + 1);
  expect(new Date(D * DAY_MS).toISOString()).toBe("2026-12-10T00:00:00.000Z");
});

test("the first size, and the first of a month, are exact", () => {
  expect(billedSize(undefined, D, 123)).toBe(123);
  const last = { day: day("2026-12-31"), billed: 5 * GB };
  expect(billedSize(last, day("2027-01-01"), 5 * GB + 1)).toBe(5 * GB + 1);
  // also if the 1st itself has no record, or a year has passed
  expect(billedSize(last, day("2027-01-03"), 5 * GB + 1)).toBe(5 * GB + 1);
  expect(billedSize(last, day("2027-12-31"), 5 * GB + 1)).toBe(5 * GB + 1);
});

test("it goes down at once, and up only by 1 GB and a tenth", () => {
  const after = (billed: number, measured: number) =>
    billedSize({ day: D - 1, billed }, D, measured);
  expect(after(5 * GB, 5 * GB - 1)).toBe(5 * GB - 1);
  expect(after(5 * GB, 5 * GB)).toBe(5 * GB);
  expect(after(5 * GB, 6 * GB - 1)).toBe(5 * GB);
  expect(after(5 * GB, 6 * GB)).toBe(6 * GB);
  expect(after(100 * GB, 110 * GB - 1)).toBe(100 * GB);
  expect(after(100 * GB, 110 * GB)).toBe(110 * GB);
});

/** 120 days from the first of a month on: [changes, billed / measured] */
function bill(size: (i: number) => number): [number, number] {
  const first = day("2026-09-01");
  let last: { day: number; billed: number } | undefined;
  let [changes, sum, used] = [0, 0, 0];
  for (let i = 0; i < 120; i++) {
    const measured = Math.round(size(i) * GB);
    const billed = billedSize(last, first + i, measured);
    expect(billed).toBeLessThanOrEqual(measured);
    if (last && billed !== last.billed) changes += 1;
    last = { day: first + i, billed };
    sum += billed;
    used += measured;
  }
  return [changes, sum / used];
}

test("few changes, never more than was measured, and not much less", () => {
  expect(bill(() => 200)).toEqual([0, 1]);
  // grows by 10 MB a day: once a month
  let [changes, part] = bill((i) => 3.1 + i * 0.01);
  expect(changes).toBe(3);
  expect(part).toBeGreaterThan(0.95);
  // by 0.5 GB a day
  [changes, part] = bill((i) => 10 + i * 0.5);
  expect(changes).toBeLessThan(30);
  expect(part).toBeGreaterThan(0.93);
  // a bit up and down each day, as saves and their clean-up do
  [changes, part] = bill((i) => 20 + (i % 2) * 0.5);
  expect(changes).toBeLessThanOrEqual(8);
  expect(part).toBeGreaterThan(0.97);
  // 60 GB for 20 days
  [changes, part] = bill((i) => (i >= 40 && i < 60 ? 62 : 2));
  expect([changes, part]).toEqual([2, 1]);
});
