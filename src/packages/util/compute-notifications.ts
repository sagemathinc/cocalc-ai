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

/** What a VM's cloud drive costs its owner now, whether the VM runs or not. */
export interface CloudDriveCost {
  gb: number;
  usd_per_month: number;
}

// Private bay-service transport, not a public account mutation.
export interface ComputeResourceNotice {
  id: string;
  account_id: string;
  resource_id: string;
  resource_kind: "vm" | "volume";
  resource_name: string;
  action: "stop" | "delete";
  /** scheduled: it will be deleted, as its owner's account, or the course that paid for
   * it, can't pay for it. Only this has the fields down to no_reservation: for the
   * owner's account no_funding (the reasons) and keep_days, for a course recipient.
   * unpaid: its owner's account can't pay for it, and there is no such date (with
   * no_funding only) */
  phase: "requested" | "completed" | "scheduled" | "unpaid";
  no_funding?: NoFundingReason[];
  /** how long it is kept after this notice at least. The home bay decides about the
   * date (see the receipt). */
  keep_days?: number;
  /** the date that the owner was told before, if any; for a course the date itself */
  delete_at?: string;
  recipient?: "student" | "instructor";
  /** The course never had a reservation for it: more credit doesn't help. */
  no_reservation?: boolean;
  observed_at: string;
  /** The VM has its /home there, and that costs its owner something. (Not once the VM's
   * deletion was requested.) */
  cloud_drive?: CloudDriveCost;
  /** Instead of that, once its deletion was requested: what became of the drive. */
  cloud_drive_is?: "deleted" | "kept";
  /** Why CoCalc stopped or deleted it, when not the user or a schedule. */
  reason?: "spot_price_above_max" | "no_funding";
}

/** Of a "scheduled" or "unpaid" notice: when it was stored and the date that it says,
 * if any. The same for each try to send it. */
export interface ComputeResourceReceipt {
  delivered_at: string;
  delete_at?: string;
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
