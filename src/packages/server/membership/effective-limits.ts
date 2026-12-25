/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import type {
  DedicatedHostEgressPolicy,
  MembershipEffectiveLimits,
  MembershipEgressPolicy,
  MembershipResolution,
  MembershipUsageLimits,
} from "@cocalc/conat/hub/api/purchases";
import { sagebrushSafeInteger } from "@cocalc/util/sagebrush-sync-limits";

const EGRESS_POLICIES = new Set<MembershipEgressPolicy>([
  "metered-shared-hosts",
  "all-shared-hosts",
  "disabled",
]);

const DEDICATED_HOST_EGRESS_POLICIES = new Set<DedicatedHostEgressPolicy>([
  "tier-capped",
  "meter-and-bill",
  "disabled",
]);

function normalizeNonNegativeInteger(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  return Math.floor(value);
}

function normalizeNonNegativeNumber(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  return value;
}

function normalizeEgressPolicy(
  value: unknown,
): MembershipEgressPolicy | undefined {
  return typeof value === "string" &&
    EGRESS_POLICIES.has(value as MembershipEgressPolicy)
    ? (value as MembershipEgressPolicy)
    : undefined;
}

function normalizeDedicatedHostEgressPolicy(
  value: unknown,
): DedicatedHostEgressPolicy | undefined {
  return typeof value === "string" &&
    DEDICATED_HOST_EGRESS_POLICIES.has(value as DedicatedHostEgressPolicy)
    ? (value as DedicatedHostEgressPolicy)
    : undefined;
}

function normalizeBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

export function normalizeMembershipEffectiveLimits(
  usageLimits?: MembershipUsageLimits | null,
): MembershipEffectiveLimits {
  return {
    shared_compute_priority: normalizeNonNegativeInteger(
      usageLimits?.shared_compute_priority,
    ),
    browser_idle_timeout_seconds: normalizeNonNegativeInteger(
      usageLimits?.browser_idle_timeout_seconds,
    ),
    total_storage_soft_bytes: normalizeNonNegativeInteger(
      usageLimits?.total_storage_soft_bytes,
    ),
    total_storage_hard_bytes: normalizeNonNegativeInteger(
      usageLimits?.total_storage_hard_bytes,
    ),
    max_projects: normalizeNonNegativeInteger(usageLimits?.max_projects),
    max_named_agents: normalizeNonNegativeInteger(
      usageLimits?.max_named_agents,
    ),
    max_agent_network_members: normalizeNonNegativeInteger(
      usageLimits?.max_agent_network_members,
    ),
    max_sponsored_running_projects: normalizeNonNegativeInteger(
      usageLimits?.max_sponsored_running_projects,
    ),
    max_snapshots_per_project: normalizeNonNegativeInteger(
      usageLimits?.max_snapshots_per_project,
    ),
    max_backups_per_project: normalizeNonNegativeInteger(
      usageLimits?.max_backups_per_project,
    ),
    egress_5h_bytes: normalizeNonNegativeInteger(usageLimits?.egress_5h_bytes),
    egress_7d_bytes: normalizeNonNegativeInteger(usageLimits?.egress_7d_bytes),
    control_plane_egress_5h_bytes: normalizeNonNegativeInteger(
      usageLimits?.control_plane_egress_5h_bytes,
    ),
    control_plane_egress_7d_bytes: normalizeNonNegativeInteger(
      usageLimits?.control_plane_egress_7d_bytes,
    ),
    cpu_5h_seconds: normalizeNonNegativeNumber(usageLimits?.cpu_5h_seconds),
    cpu_7d_seconds: normalizeNonNegativeNumber(usageLimits?.cpu_7d_seconds),
    egress_policy: normalizeEgressPolicy(usageLimits?.egress_policy),
    dedicated_host_egress_policy: normalizeDedicatedHostEgressPolicy(
      usageLimits?.dedicated_host_egress_policy,
    ),
    credit_spend_limit_5h_usd: normalizeNonNegativeNumber(
      usageLimits?.credit_spend_limit_5h_usd,
    ),
    credit_spend_limit_7d_usd: normalizeNonNegativeNumber(
      usageLimits?.credit_spend_limit_7d_usd,
    ),
    prepaid_host_usage_limit_5h_usd: normalizeNonNegativeNumber(
      usageLimits?.prepaid_host_usage_limit_5h_usd,
    ),
    prepaid_host_usage_limit_7d_usd: normalizeNonNegativeNumber(
      usageLimits?.prepaid_host_usage_limit_7d_usd,
    ),
    notification_email_send_limit_5h: normalizeNonNegativeInteger(
      usageLimits?.notification_email_send_limit_5h,
    ),
    notification_email_send_limit_7d: normalizeNonNegativeInteger(
      usageLimits?.notification_email_send_limit_7d,
    ),
    invite_email_send_enabled: normalizeBoolean(
      usageLimits?.invite_email_send_enabled,
    ),
    invite_email_daily_count: normalizeNonNegativeInteger(
      usageLimits?.invite_email_daily_count,
    ),
    invite_email_hourly_count: normalizeNonNegativeInteger(
      usageLimits?.invite_email_hourly_count,
    ),
    invite_email_recipients_per_batch: normalizeNonNegativeInteger(
      usageLimits?.invite_email_recipients_per_batch,
    ),
    direct_message_requests_per_day: normalizeNonNegativeInteger(
      usageLimits?.direct_message_requests_per_day,
    ),
    direct_message_request_recipients_per_day: normalizeNonNegativeInteger(
      usageLimits?.direct_message_request_recipients_per_day,
    ),
    invite_email_pending_per_project: normalizeNonNegativeInteger(
      usageLimits?.invite_email_pending_per_project,
    ),
    invite_email_pending_per_course: normalizeNonNegativeInteger(
      usageLimits?.invite_email_pending_per_course,
    ),
    invite_email_resend_cooldown_minutes: normalizeNonNegativeInteger(
      usageLimits?.invite_email_resend_cooldown_minutes,
    ),
    invite_email_custom_message_max_chars: normalizeNonNegativeInteger(
      usageLimits?.invite_email_custom_message_max_chars,
    ),
    invite_email_allow_project_title: normalizeBoolean(
      usageLimits?.invite_email_allow_project_title,
    ),
    invite_email_allow_course_title: normalizeBoolean(
      usageLimits?.invite_email_allow_course_title,
    ),
    invite_email_allow_urls: normalizeBoolean(
      usageLimits?.invite_email_allow_urls,
    ),
    invite_email_link_copy_enabled: normalizeBoolean(
      usageLimits?.invite_email_link_copy_enabled,
    ),
    project_max_collaborators_and_pending_invites: normalizeNonNegativeInteger(
      usageLimits?.project_max_collaborators_and_pending_invites,
    ),
    course_max_students_and_pending_invites: normalizeNonNegativeInteger(
      usageLimits?.course_max_students_and_pending_invites,
    ),
    acp_max_queued_per_account: normalizeNonNegativeInteger(
      usageLimits?.acp_max_queued_per_account,
    ),
    acp_max_queued_per_thread: normalizeNonNegativeInteger(
      usageLimits?.acp_max_queued_per_thread,
    ),
    acp_max_running_per_account: normalizeNonNegativeInteger(
      usageLimits?.acp_max_running_per_account,
    ),
    acp_max_running_per_project: normalizeNonNegativeInteger(
      usageLimits?.acp_max_running_per_project,
    ),
    acp_max_active_automations_per_project: normalizeNonNegativeInteger(
      usageLimits?.acp_max_active_automations_per_project,
    ),
    sensor_min_interval_minutes: normalizeNonNegativeInteger(
      usageLimits?.sensor_min_interval_minutes,
    ),
    sensor_max_wakes_per_day: normalizeNonNegativeInteger(
      usageLimits?.sensor_max_wakes_per_day,
    ),
    sensor_max_active_watchers: normalizeNonNegativeInteger(
      usageLimits?.sensor_max_active_watchers,
    ),
    sensor_max_active_watchers_per_agent: normalizeNonNegativeInteger(
      usageLimits?.sensor_max_active_watchers_per_agent,
    ),
    agent_memory_max_notes: normalizeNonNegativeInteger(
      usageLimits?.agent_memory_max_notes,
    ),
    agent_memory_max_mb: normalizeNonNegativeInteger(
      usageLimits?.agent_memory_max_mb,
    ),
    cloud_home_max_volumes: normalizeNonNegativeInteger(
      usageLimits?.cloud_home_max_volumes,
    ),
    cloud_home_max_gb: normalizeNonNegativeInteger(
      usageLimits?.cloud_home_max_gb,
    ),
    blob_account_total_bytes: normalizeNonNegativeInteger(
      usageLimits?.blob_account_total_bytes,
    ),
    blob_account_count: normalizeNonNegativeInteger(
      usageLimits?.blob_account_count,
    ),
    blob_project_total_bytes: normalizeNonNegativeInteger(
      usageLimits?.blob_project_total_bytes,
    ),
    blob_project_count: normalizeNonNegativeInteger(
      usageLimits?.blob_project_count,
    ),
    public_directory_shares: normalizeNonNegativeInteger(
      usageLimits?.public_directory_shares,
    ),
    rootfs_count: normalizeNonNegativeInteger(usageLimits?.rootfs_count),
    rootfs_total_storage_gb: normalizeNonNegativeNumber(
      usageLimits?.rootfs_total_storage_gb,
    ),
    rootfs_max_storage_gb: normalizeNonNegativeNumber(
      usageLimits?.rootfs_max_storage_gb,
    ),
    rootfs_oci_images: normalizeBoolean(usageLimits?.rootfs_oci_images),
    // (exactly the values Sagebrush can read: anything else is dropped, so
    // the tier template's value is used; see util/sagebrush-sync-limits.ts)
    sagebrush_storage_bytes: sagebrushSafeInteger(
      usageLimits?.sagebrush_storage_bytes,
    ),
    sagebrush_max_file_bytes: sagebrushSafeInteger(
      usageLimits?.sagebrush_max_file_bytes,
    ),
    sagebrush_private_links: normalizeBoolean(
      usageLimits?.sagebrush_private_links,
    ),
    sagebrush_sync_enabled: normalizeBoolean(
      usageLimits?.sagebrush_sync_enabled,
    ),
    sagebrush_sync_version_bytes: sagebrushSafeInteger(
      usageLimits?.sagebrush_sync_version_bytes,
    ),
    sagebrush_sync_read_bytes_per_day: sagebrushSafeInteger(
      usageLimits?.sagebrush_sync_read_bytes_per_day,
    ),
    sagebrush_sync_retention_days: sagebrushSafeInteger(
      usageLimits?.sagebrush_sync_retention_days,
    ),
  };
}

export function getEffectiveMembershipUsageLimits(
  resolution?: Pick<
    MembershipResolution,
    "effective_limits" | "entitlements"
  > | null,
): MembershipEffectiveLimits {
  if (resolution?.effective_limits != null) {
    return normalizeMembershipEffectiveLimits(resolution.effective_limits);
  }
  return normalizeMembershipEffectiveLimits(
    resolution?.entitlements?.usage_limits,
  );
}
