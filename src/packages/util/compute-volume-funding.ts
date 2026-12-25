/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

import type { ComputeVmFundingSource } from "./compute-vm-funding";

// Public projection only. The volume owning bay and payer home authorize all
// mutations; attaching to a VM never changes this independent funding policy.
// createVolume.funding_source selects this volume's independent source.
// createVm.home_volume attaches without transferring its payer.
// resizeVolume pins expected_funding_version and idempotency_key; added storage
// is reserved before growth. Protected storage cannot attach or grow. Personal
// extension requires separate approval, never setVolumeFundingMode.
// Public sources retain pool/grant identity but may redact the payer UUID.
export interface ComputeVolumeFundingStatus {
  source: ComputeVmFundingSource;
  payer_account_id?: string;
  label: string;
  state: string;
  funding_version: string;
  as_of: string;
  lane?: "prepaid" | "postpaid";
  spent_usd?: string;
  committed_usd?: string;
  remaining_usd?: string;
  protected_storage_usd?: string;
  authorized_until?: string;
  stop_at?: string;
  /** only from an earlier version: when the volume is deleted */
  storage_delete_at?: string;
  /** personal funding of a volume without a VM: PERSONAL_VOLUME_KEPT_RULE was approved */
  after_end?: "kept";
  /** the end of the storage reserve; the volume is kept */
  storage_funded_until?: string;
  /** the course can't pay for the volume: CoCalc keeps it until then */
  retained_until?: string;
}

/** What the creator of a course VM or volume accepts. A client sends the version
 * that it showed (accept_course_retention).
 * 1 (volumes only): it is kept for a limited time after course funding ends, without saying for
 *    how long.
 * 2: CoCalc keeps it for a limited time (normally 30 days) once the course can't
 *    pay for it, with notices at the start, 7 days before and 1 day before, and
 *    then deletes it. */
export const COURSE_RETENTION_AGREEMENT = 2;

export const SPONSORED_VOLUME_UNSUPPORTED =
  "Course-funded home volumes are unavailable on this server. No personal funding fallback is permitted.";

export function requireSponsoredHomeVolumes(catalog: {
  sponsored_home_volumes?: boolean;
}): void {
  if (catalog.sponsored_home_volumes !== true)
    throw Error(SPONSORED_VOLUME_UNSUPPORTED);
}

export function requireVolumeFundingVersion(
  funding: ComputeVolumeFundingStatus | undefined,
  now = Date.now(),
): string {
  const asOf = Date.parse(funding?.as_of ?? "");
  const until = Date.parse(funding?.authorized_until ?? "");
  const stopAt = funding?.stop_at;
  const source = funding?.source;
  const version = funding?.funding_version;
  if (
    !version ||
    version.length > 512 ||
    /[\r\n\0]/.test(version) ||
    !Number.isFinite(asOf) ||
    asOf > now + 5_000 ||
    now - asOf > 45_000 ||
    !Number.isFinite(until) ||
    until <= now ||
    (stopAt != null &&
      (!Number.isFinite(Date.parse(stopAt)) || Date.parse(stopAt) <= now)) ||
    !["running", "active", "ready"].includes(funding?.state ?? "") ||
    !(source?.kind === "course"
      ? source.pool_id && source.grant_id
      : source?.kind === "personal" && source.consent_id)
  )
    throw Error(
      "Volume funding is unavailable or out of date. Reload its funding status before attaching or enlarging it.",
    );
  return version;
}
