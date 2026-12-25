/*
 * This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 * License: MS-RSL - see LICENSE.md for details
 */
import type { VolumePersonalFundingTerms } from "@cocalc/util/compute-volume-personal-funding";
import type { PersonalVolumeApprovalReview } from "@cocalc/util/compute-personal-funding-review";
export type { PersonalVolumeApprovalReview } from "@cocalc/util/compute-personal-funding-review";
import {
  fundingAmount,
  fundingDate,
  fundingId,
} from "@cocalc/util/compute-funding";

export type PersonalVolumeApprovalTerms = VolumePersonalFundingTerms & {
  kind: "personalVolumeFunding";
};

export function normalizePersonalVolumeApprovalTerms(
  input: PersonalVolumeApprovalTerms,
): PersonalVolumeApprovalTerms {
  if (
    input.kind !== "personalVolumeFunding" ||
    !["prepaid", "postpaid"].includes(input.lane) ||
    ![undefined, "kept"].includes(input.after_end)
  )
    throw Error("Invalid personal storage funding terms.");
  return {
    kind: "personalVolumeFunding",
    volume_id: fundingId(input.volume_id, "Volume"),
    expected_funding_version: fundingId(
      input.expected_funding_version,
      "Volume funding version",
    ),
    lane: input.lane,
    cap_usd: fundingAmount(input.cap_usd, { positive: true, cents: true }),
    ends_at: fundingDate(input.ends_at),
    ...(input.after_end ? { after_end: input.after_end } : {}),
  };
}

/** Terms from an earlier version say that the disk is deleted after their end. They
 * can't be reviewed or approved any more. (What was approved before still counts: see
 * volume-funding.ts.) */
export function requireKeptVolumeTerms({
  after_end,
}: Pick<VolumePersonalFundingTerms, "after_end">): void {
  if (after_end !== "kept")
    throw Error(
      "What happens to this disk after the end of its funding has changed. Reload the page and make a new request.",
    );
}

export function validatePersonalVolumeApprovalReview(
  payer: string,
  terms: VolumePersonalFundingTerms,
  review: PersonalVolumeApprovalReview,
): PersonalVolumeApprovalReview {
  if (
    review.owner_account_id !== payer ||
    review.volume_id !== terms.volume_id ||
    review.funding_epoch !== terms.expected_funding_version ||
    !review.volume_name?.trim() ||
    !review.owning_bay_id?.trim() ||
    !Number.isSafeInteger(review.resource_generation) ||
    review.resource_generation < 1 ||
    !Number.isSafeInteger(review.attachment_generation) ||
    review.attachment_generation < 0 ||
    !Number.isSafeInteger(review.size_gb) ||
    review.size_gb < 1
  )
    throw Error("Personal storage identity or funding changed.");
  fundingAmount(review.hourly_usd, { positive: true });
  fundingAmount(review.protected_storage_usd);
  fundingDate(review.storage_delete_at);
  return review;
}
