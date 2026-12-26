/*
 * This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 * License: MS-RSL - see LICENSE.md for details
 */
import type { VmPersonalFundingConsent } from "./compute-vm-funding";

export interface VolumePersonalFundingTerms {
  volume_id: string;
  expected_funding_version: string;
  lane: "prepaid" | "postpaid";
  cap_usd: string;
  ends_at: string;
  /** Whoever approves these terms is told PERSONAL_VOLUME_KEPT_RULE. With terms
   * without it (from an earlier version), nothing is charged beyond their limit and
   * end, and nothing deletes the disk by itself either. */
  after_end?: "kept";
}

/** What approving it means for the disk once the agreement is over. Said wherever its
 * owner is asked for it. */
export const PERSONAL_VOLUME_KEPT_RULE =
  "The limit and the end time are for this agreement. Once it is over, for any reason (its end time, its limit, because you cancel it, or because CoCalc can't renew it), the disk is like any other disk that you pay for: it is kept and charged to your account at its usual price until you delete it, also beyond this limit. If your account can't pay for it, CoCalc sends you notices with the date and then deletes it.";

/** For an agreement without `after_end`, whose approval said something else. */
export const EARLIER_PERSONAL_VOLUME_RULE =
  "This agreement is from an earlier version. Its limit also pays for storing the disk for up to 72 hours after it has ended. After that nothing is charged to you, and nothing deletes the disk by itself. But you can't use the disk once the agreement has ended, until you approve new funding for it.";

export interface VolumePersonalFundingPreview {
  terms: VolumePersonalFundingTerms;
  volume_name: string;
  size_gb: number;
  hourly_usd: string;
  protected_storage_usd: string;
  /** the end of the protected storage: nothing deletes the disk then */
  storage_delete_at: string;
  available_usd: string;
  as_of: string;
}

export interface VolumePersonalFundingConsent extends Omit<
  VmPersonalFundingConsent,
  "terms"
> {
  terms: VolumePersonalFundingTerms;
}

export interface VolumePersonalFundingApi {
  previewVolumePersonalFunding(opts: {
    terms: VolumePersonalFundingTerms;
  }): Promise<VolumePersonalFundingPreview>;
  proposeVolumePersonalFunding(opts: {
    operation_id: string;
    terms: VolumePersonalFundingTerms;
  }): Promise<VolumePersonalFundingConsent>;
  getVolumePersonalFunding(opts: {
    volume_id: string;
  }): Promise<VolumePersonalFundingConsent | null>;
  switchVolumePersonalFunding(opts: {
    volume_id: string;
    consent_id: string;
    expected_version: number;
    operation_id: string;
  }): Promise<VolumePersonalFundingConsent>;
  clearVolumePersonalFunding(opts: {
    volume_id: string;
    consent_id: string;
    expected_version: number;
    operation_id: string;
  }): Promise<VolumePersonalFundingConsent>;
}
