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

// A volume's size and rate are kept twice while growth is pending. size_gb and
// billing.rate (since billing.rate_since) are what the provider confirmed, and
// all that is ever billed. desired_size_gb and billing.requested are what the
// owner asked for. confirmComputeVolumeSize turns the second into the first.

import type { ComputeVolumeRow } from "./types";
import { effectiveComputeVolumeSizeGb } from "./volume-size";

export interface RequestedVolumeSize {
  size_gb: number;
  rate?: Record<string, any>;
  since?: string;
  // tries that didn't end with the disk confirmed, and when the next one is
  // allowed; a new request from the owner starts over
  tries?: number;
  retry_at?: string;
}

/** Growth requested and not yet confirmed or dropped, even if it was cancelled
 * since. Growth requested by an earlier version (and any course volume's) has
 * no `requested`, only the desired size: its rate is already billing.rate. */
export function pendingComputeVolumeGrowth(
  volume: ComputeVolumeRow,
): RequestedVolumeSize | undefined {
  const billing = volume.metadata?.billing;
  if (billing?.requested && !billing.course_funding) return billing.requested;
  if (volume.desired_size_gb > volume.size_gb)
    return { size_gb: volume.desired_size_gb, rate: billing?.rate };
}

/** The owner asked for the current size again while growth was pending. */
export function computeVolumeGrowthCancelled(
  volume: ComputeVolumeRow,
): boolean {
  return (
    !!pendingComputeVolumeGrowth(volume) &&
    volume.desired_size_gb <= volume.size_gb
  );
}

/** The last tries failed: the next one waits, so a provider that keeps
 * refusing, or never reports the size, isn't asked every few seconds. */
export function computeVolumeGrowthPaused(volume: ComputeVolumeRow): boolean {
  const until = pendingComputeVolumeGrowth(volume)?.retry_at;
  return until != null && new Date(until).valueOf() > Date.now();
}

/** Whether the volume's stored rate isn't yet applied to its billing. */
export function computeVolumeTermsUnapplied(volume: ComputeVolumeRow): boolean {
  const billing = volume.metadata?.billing;
  return (
    billing?.rate_since != null &&
    `${billing.rate_since}` !== `${billing.rate_applied_since ?? ""}`
  );
}

/** A switch to another funding was requested, and isn't recorded yet. */
export function volumeFundingSwitchPending(volume: ComputeVolumeRow): boolean {
  const pending = volume.metadata?.billing?.pending_funding_mode;
  return !!pending && pending !== volume.funding_mode;
}

/** A deleted volume's billing that was closed before the deletion, e.g. by an
 * interrupted funding switch: the time since then is still to be billed. (On a
 * deleted volume, "closed" means done.) */
export const VOLUME_BILLING_UNBILLED = "unbilled";

/** The current terms have no purchase yet (nor, for the site, a record): a
 * new rate, billing left closed, or a recorded switch (a requested one is
 * "transitioning" too, but the old funding's purchase is still open). Nothing
 * is owed before the volume is ready, nor once a deleted volume's billing is
 * closed. */
export function computeVolumeTermsUnbilled(volume: ComputeVolumeRow): boolean {
  if (!volume.ready_at) return false;
  switch (volume.billing_state) {
    case "closed":
      return !volume.deleted_at;
    case VOLUME_BILLING_UNBILLED:
      return true;
    case "transitioning":
      if (!volumeFundingSwitchPending(volume)) return true;
  }
  return computeVolumeTermsUnapplied(volume);
}

/** Ready, and nothing was ever charged for it: its first purchase couldn't be opened
 * yet. It begins when it is opened, and the time before isn't charged, since that
 * delay isn't its owner's doing. So nothing is owed for it. */
export const computeVolumeNeverCharged = (volume: ComputeVolumeRow): boolean =>
  !!volume.ready_at &&
  !volume.billing_updated_at &&
  volume.funding_mode !== "site-funded" &&
  !volume.metadata?.billing?.course_funding;

/** A change of rate, size or funding that billing hasn't recorded yet. Only
 * the current terms and their start are kept, so another change now would
 * lose the time in between: it is refused, or waits, until this is false. */
export function computeVolumeBillingOwed(volume: ComputeVolumeRow): boolean {
  if (!volume.ready_at || volume.metadata?.billing?.course_funding)
    return false;
  return (
    computeVolumeTermsUnbilled(volume) || volumeFundingSwitchPending(volume)
  );
}

export const COMPUTE_VOLUME_BILLING_OWED_ERROR =
  "billing for the last change to this volume isn't recorded yet; try again in a minute";

// (the disk there is, which some providers round up from size_gb: what the UI
//  shows as the current size, and the least it accepts)
const currentDiskSizeGb = (volume: ComputeVolumeRow) =>
  Math.max(
    effectiveComputeVolumeSizeGb(volume.provider, volume.size_gb),
    volume.effective_size_gb || 0,
  );

/** The owner asks for no more than the disk there is, while growth is pending:
 * that cancels it. */
export function cancelsComputeVolumeGrowth(
  volume: ComputeVolumeRow,
  size_gb: number,
): boolean {
  const pending = pendingComputeVolumeGrowth(volume);
  return (
    !!pending &&
    size_gb !== pending.size_gb &&
    size_gb >= volume.size_gb &&
    size_gb <= currentDiskSizeGb(volume)
  );
}

/** Why the owner can't ask for this size now, if so. */
export function computeVolumeSizeRequestError(
  volume: ComputeVolumeRow,
  size_gb: number,
): string | undefined {
  if (size_gb < volume.size_gb) return "compute volumes cannot be shrunk";
  const pending = pendingComputeVolumeGrowth(volume);
  if (!pending)
    return size_gb > volume.size_gb && computeVolumeBillingOwed(volume)
      ? COMPUTE_VOLUME_BILLING_OWED_ERROR
      : undefined;
  if (
    size_gb === pending.size_gb ||
    cancelsComputeVolumeGrowth(volume, size_gb)
  )
    return;
  return computeVolumeGrowthCancelled(volume)
    ? `growing this volume to ${pending.size_gb} GB is being cancelled; try again in a minute`
    : `this volume is still being grown to ${pending.size_gb} GB; request ${pending.size_gb} GB again to retry, or its current size, ${currentDiskSizeGb(volume)} GB, to cancel that first`;
}

/** When a funding switch whose work has begun takes effect. It is stored before
 * the old funding is billed until then, and stays until the switch is recorded
 * or the old funding goes on from there (each then is a newer change), so it
 * is the same for every try. */
export function computeVolumeSwitchTime(
  volume: ComputeVolumeRow,
): Date | undefined {
  const at = volume.metadata?.billing?.switch_at;
  if (at != null && new Date(at) > volumeBillingTermsVersion(volume))
    return new Date(at);
}

/** Which of the volume's billing terms a caller has: the latest time any of
 * them changed, from the row alone, so it only ever grows. A purchase keeps
 * it, and a caller with older terms can't close or replace that purchase. */
export function volumeBillingTermsVersion(volume: ComputeVolumeRow): Date {
  const billing = volume.metadata?.billing;
  const times = [
    volume.created_at,
    volume.ready_at,
    billing?.rate_since,
    volume.resized_at,
    billing?.funding_since,
  ]
    .map((t) => (t == null ? NaN : new Date(t).valueOf()))
    .filter((t) => Number.isFinite(t));
  return new Date(times.length ? Math.max(...times) : 0);
}

/** Where a purchase for the volume's current terms starts: the latest of
 * ready_at, the last rate change, the last growth the provider confirmed and
 * the last funding switch. */
export function volumeBillingTermsStart(volume: ComputeVolumeRow): Date {
  const billing = (volume.metadata as any)?.billing;
  const times = [
    volume.ready_at,
    billing?.rate_since,
    // (growth confirmed before its rate_since was written with it)
    volume.resized_at,
    billing?.funding_since,
    // (a switch made before funding_since was kept, whose purchase never
    //  opened: the old funding was billed up to here)
    billing?.funding_since == null &&
    ["transitioning", "closed", VOLUME_BILLING_UNBILLED].includes(
      volume.billing_state ?? "",
    )
      ? volume.billing_updated_at
      : null,
  ]
    .map((t) => (t == null ? NaN : new Date(t).valueOf()))
    .filter((t) => Number.isFinite(t));
  return times.length ? new Date(Math.max(...times)) : new Date();
}
