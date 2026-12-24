/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The size that a volume is billed at. Each closed purchase is rounded to a cent, so
// a size that followed every measurement would misbill small homes. So it follows
// only when it matters. It is never above what was measured.

import { CLOUD_HOME_GB } from "@cocalc/util/consts/cloud-home-price";

export const DAY_MS = 24 * 60 * 60_000;

/** The days are numbered from 1970-01-01, in UTC. */
export const dayOf = (time: Date | number): number =>
  Math.floor(Number(time) / DAY_MS);

const month = (day: number) => new Date(day * DAY_MS).toISOString().slice(0, 7);

/** What is billed on `day`, for which `measured` bytes count. `last`: the last day
 * before it that has a record. */
export function billedSize(
  last: { day: number; billed: number } | undefined,
  day: number,
  measured: number,
): number {
  if (!last || month(last.day) !== month(day)) return measured;
  const low = measured - last.billed;
  return low < 0 || (low >= CLOUD_HOME_GB && low >= last.billed / 10)
    ? measured
    : last.billed;
}
