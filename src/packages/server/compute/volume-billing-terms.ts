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

/** Where a purchase for the volume's current terms starts: the latest of
 * ready_at, the last rate change, the last growth the provider confirmed and
 * the last funding switch. */
export function volumeBillingTermsStart(volume: ComputeVolumeRow): Date {
  const billing = (volume.metadata as any)?.billing;
  const times = [
    volume.ready_at,
    billing?.rate_since,
    // (growth is written with its rate when it is requested, but the larger
    //  disk exists, and is charged, only once the provider has grown it)
    volume.resized_at,
    billing?.funding_since,
    // (a switch made before funding_since was kept, whose purchase never
    //  opened: the old funding was billed up to here)
    billing?.funding_since == null &&
    (volume.billing_state === "transitioning" ||
      volume.billing_state === "closed")
      ? volume.billing_updated_at
      : null,
  ]
    .map((t) => (t == null ? NaN : new Date(t).valueOf()))
    .filter((t) => Number.isFinite(t));
  return times.length ? new Date(Math.max(...times)) : new Date();
}
