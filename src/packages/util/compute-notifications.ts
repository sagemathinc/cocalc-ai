import type { NoFundingReason } from "./compute-unfunded-deletion";

export const LOW_CREDIT_NOTIFICATIONS = "low_credit_notifications";
export const LOW_CREDIT_THRESHOLD_USD = "low_credit_threshold_usd";
export const LOW_COURSE_CREDIT_NOTIFICATIONS =
  "low_course_credit_notifications";
export const LOW_COURSE_CREDIT_THRESHOLD_USD =
  "low_course_credit_threshold_usd";
export const LOW_SPONSORED_COMPUTE_NOTIFICATIONS =
  "low_sponsored_compute_notifications";
export const LOW_SPONSORED_COMPUTE_THRESHOLD_USD =
  "low_sponsored_compute_threshold_usd";
export const DEFAULT_LOW_CREDIT_THRESHOLD_USD = 10;

// Private bay-service transport, not a public account mutation.
export interface ComputeResourceNotice {
  id: string;
  account_id: string;
  resource_id: string;
  resource_kind: "vm" | "volume";
  resource_name: string;
  action: "stop" | "delete";
  /** scheduled: it will be deleted, as its owner's account can't pay for it, for
   * these reasons (only this has the three fields after it) */
  phase: "requested" | "completed" | "scheduled";
  no_funding?: NoFundingReason[];
  /** how long it is kept after this notice at least, and the date that the owner was
   * told before, if any. The home bay decides about the date (see the receipt). */
  keep_days?: number;
  delete_at?: string;
  observed_at: string;
  /** Why CoCalc stopped or deleted it, when not the user or a schedule. */
  reason?: "spot_price_above_max" | "no_funding";
}

/** Of a "scheduled" notice: when it was stored and the date that it says. The same
 * for each try to send it. */
export interface ComputeResourceReceipt {
  delivered_at: string;
  delete_at: string;
}

export function lowCreditThreshold(
  settings: Record<string, unknown> | null | undefined,
  source: "personal" | "course" | "sponsored" = "personal",
): number | undefined {
  const enabled =
    source === "sponsored"
      ? LOW_SPONSORED_COMPUTE_NOTIFICATIONS
      : source === "course"
        ? LOW_COURSE_CREDIT_NOTIFICATIONS
        : LOW_CREDIT_NOTIFICATIONS;
  const key =
    source === "sponsored"
      ? LOW_SPONSORED_COMPUTE_THRESHOLD_USD
      : source === "course"
        ? LOW_COURSE_CREDIT_THRESHOLD_USD
        : LOW_CREDIT_THRESHOLD_USD;
  if (settings?.[enabled] !== true) return;
  const value = settings[key] ?? DEFAULT_LOW_CREDIT_THRESHOLD_USD;
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < 1 ||
    value > (source === "sponsored" ? 1_000_000 : 1000)
  )
    return;
  return value;
}
