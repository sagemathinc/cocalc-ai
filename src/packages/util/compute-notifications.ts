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
  /** cloud_volume: a kept cloud /home volume (only with action delete,
   * phase requested and reason cloud_home_volume_expiring) */
  resource_kind: "vm" | "volume" | "cloud_volume";
  resource_name: string;
  action: "stop" | "delete";
  phase: "requested" | "completed";
  /** the VM's /home is a cloud drive (its stop saves it first) */
  cloud_home?: boolean;
  observed_at: string;
  /** Why CoCalc stopped it, when not the user or a schedule; or why a
   * requested stop can't finish (a cloud /home VM whose final save fails). */
  reason?: ComputeResourceNoticeReason;
  /** cloud_home_volume_expiring: when the kept volume is deleted, and how
   * many days a renewal gives */
  expires_at?: string;
  renew_days?: number;
  /** "payer": the copy for a course VM's payer (the instructor), not its
   * owner (a student): its own text */
  audience?: "payer";
  /** a course VM (its course funding pays): the owner (a student) can't
   * change its deadline themselves */
  course?: boolean;
}

export const COMPUTE_RESOURCE_NOTICE_REASONS = [
  "spot_price_above_max",
  /** the VM's deletion deadline passed: stopped (with a final save) and kept */
  "lease_expired",
  /** its course's funding ended: stopped (with a final save) and kept */
  "course_funding_ended",
  /** unpaid (personal funding ran out): stopped (with a final save) and kept */
  "billing_unpaid",
  /** the deletion deadline passed, but its stop failed again and again:
   * CoCalc gave up retrying, the VM may still be running (admins alerted) */
  "lease_expired_stop_failed",
  /** the final save of /home keeps failing: the VM keeps running */
  "cloud_home_save_failing",
  /** someone else saved /home meanwhile: the owner decides */
  "cloud_home_save_stale",
  /** /home's HEAD needs an operator's repair, or the record of this
   * server's restore is missing: the owner decides */
  "cloud_home_save_blocked",
  /** restoring /home failed: the VM was stopped */
  "cloud_home_restore_failed",
  /** a kept cloud /home volume is deleted soon unless renewed */
  "cloud_home_volume_expiring",
] as const;

export type ComputeResourceNoticeReason =
  (typeof COMPUTE_RESOURCE_NOTICE_REASONS)[number];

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
