/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// When a volume's current billing terms began, kept on the row so every
// retry of the work that applies them uses the same time.
//
// A volume's account billing is one open purchase at a time. When its terms
// change (its rate or pricing snapshot, or its funding), the open purchase is
// closed and a new one opened at the moment of the change. Only the first
// purchase starts at ready_at; a later one starting there would charge the
// new terms for time already charged (or paid by the site) under the old.

import type { ComputeVolumeRow } from "./types";
import { isDeepStrictEqual } from "node:util";

type Billing = Record<string, any> | undefined;

/** The billing metadata with a new rate: rate_since is the time of the
 * change, or kept as it was when neither the rate nor its pricing snapshot
 * changed. */
export function billingWithVolumeRate(
  billing: Billing,
  rate: Record<string, any>,
  now: Date,
): Record<string, any> {
  const unchanged =
    `${billing?.rate?.hourly_cost_usd ?? ""}` === `${rate?.hourly_cost_usd}` &&
    isDeepStrictEqual(
      billing?.rate?.pricing_snapshot ?? null,
      rate?.pricing_snapshot ?? null,
    );
  return {
    ...(billing ?? {}),
    rate,
    rate_since: unchanged ? (billing?.rate_since ?? null) : now.toISOString(),
  };
}

/** Where a purchase for the volume's current terms starts: the latest of
 * ready_at, the last rate change and the last funding switch. */
export function volumeBillingTermsStart(volume: ComputeVolumeRow): Date {
  const billing = (volume.metadata as any)?.billing;
  const times = [volume.ready_at, billing?.rate_since, billing?.funding_since]
    .map((t) => (t == null ? NaN : new Date(t).valueOf()))
    .filter((t) => Number.isFinite(t));
  return times.length ? new Date(Math.max(...times)) : new Date();
}
