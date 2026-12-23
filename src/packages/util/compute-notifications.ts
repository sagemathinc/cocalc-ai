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
  /** scheduled: it is deleted at delete_at, as its owner's account can't pay for
   * it, for these reasons (only this has the two fields after it) */
  phase: "requested" | "completed" | "scheduled";
  delete_at?: string;
  no_funding?: NoFundingReason[];
  observed_at: string;
  /** Why CoCalc stopped or deleted it, when not the user or a schedule. */
  reason?: "spot_price_above_max" | "no_funding";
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
