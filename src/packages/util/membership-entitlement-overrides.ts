/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { CLOUD_HOME_DEFAULT_LIMITS } from "./cloud-home-limits";

export const MEMBERSHIP_ENTITLEMENT_OVERRIDE_DESCRIPTIONS = {
  features: {
    bandwidth_relay_abuse_exempt: {
      label: "Bandwidth relay enforcement exemption",
      adminDescription:
        "Exempts this account from automatic bandwidth-relay project stops and bans. Raw-network egress remains metered and visible. Use only for reviewed legitimate workloads, preferably with an expiration.",
      userDescription:
        "Your account has an administrator-approved bandwidth-relay enforcement exemption.",
    },
    cryptomining_abuse_exempt: {
      label: "Compute abuse enforcement exemption",
      adminDescription:
        "Exempts this account from automatic cryptomining and prohibited-QEMU project stops and bans. Use only for reviewed legitimate workloads, preferably with an expiration.",
      userDescription:
        "Your account has an administrator-approved compute abuse enforcement exemption.",
    },
  },
  project_defaults: {
    disk_quota: {
      label: "Per-project disk quota",
      unit: "MB",
      adminDescription:
        "Maximum disk quota applied to each project owned by this account when the project is started or restarted. This does not increase the account's total storage cap.",
      userDescription:
        "Maximum disk quota for each project owned by this account.",
    },
    memory: {
      label: "Project RAM",
      unit: "MB",
      adminDescription:
        "Maximum memory available to each project owned by this account when the project is started or restarted.",
      userDescription: "Maximum memory available to each project.",
    },
    memory_request: {
      label: "Project requested RAM",
      unit: "MB",
      adminDescription:
        "Requested memory for project scheduling. This should usually be at or below the project RAM limit.",
      userDescription: "Requested memory used when scheduling each project.",
    },
  },
  ai_limits: {
    units_5h: {
      label: "AI units, 5-hour window",
      unit: "units",
      adminDescription:
        "Rolling 5-hour included AI spending limit. 100 units equals US$1 of provider spend.",
      userDescription: "AI usage limit over a rolling 5-hour window.",
    },
    units_7d: {
      label: "AI units, 7-day window",
      unit: "units",
      adminDescription:
        "Rolling 7-day included AI spending limit. 100 units equals US$1 of provider spend.",
      userDescription: "AI usage limit over a rolling 7-day window.",
    },
  },
  usage_limits: {
    browser_idle_timeout_seconds: {
      label: "Browser idle timeout",
      unit: "seconds",
      adminDescription:
        "Stops sponsored project runtimes after this many seconds without an authenticated CoCalc browser tab. Zero disables the policy.",
      userDescription:
        "How long projects may keep running without an open CoCalc browser tab.",
    },
    total_storage_soft_bytes: {
      label: "Total storage soft cap",
      unit: "GB",
      adminDescription:
        "Account-wide storage cap across owned projects. When exceeded, storage-increasing operations are blocked.",
      userDescription:
        "Account-wide storage cap across projects owned by this account.",
    },
    total_storage_hard_bytes: {
      label: "Total storage hard cap",
      unit: "GB",
      adminDescription:
        "Account-wide hard storage cap across owned projects. This should normally be at or above the soft cap.",
      userDescription:
        "Account-wide hard storage cap across projects owned by this account.",
    },
    max_projects: {
      label: "Owned projects",
      unit: "projects",
      adminDescription:
        "Maximum number of projects this account can own. Collaborating on someone else's project does not count.",
      userDescription: "Maximum number of projects this account can own.",
    },
    max_named_agents: {
      label: "Named agents",
      unit: "agents",
      adminDescription:
        "Maximum number of active named agents in this account across all projects. Retired names and unnamed chat threads do not count.",
      userDescription:
        "Maximum number of active named agents in this account across all projects.",
    },
    max_agent_network_members: {
      label: "Agent Network members",
      unit: "agents",
      adminDescription:
        "Maximum active members in one Agent Network. This does not create or name agents.",
      userDescription: "Maximum members in one Agent Network.",
    },
    max_sponsored_running_projects: {
      label: "Sponsored running projects",
      unit: "projects",
      adminDescription:
        "Maximum number of simultaneously starting or running projects whose runtime is sponsored by this account. Runtime sponsorship controls shared-compute admission, priority, and RAM limits; it does not meter storage or egress.",
      userDescription:
        "Maximum number of projects this account can sponsor at the same time while they are starting or running.",
    },
    max_snapshots_per_project: {
      label: "Snapshots per project",
      unit: "snapshots",
      adminDescription:
        "Maximum retained snapshots for each project owned by this account.",
      userDescription: "Maximum retained snapshots for each project.",
    },
    max_backups_per_project: {
      label: "Backups per project",
      unit: "backups",
      adminDescription:
        "Maximum retained backups for each project owned by this account.",
      userDescription: "Maximum retained backups for each project.",
    },
    egress_5h_bytes: {
      label: "Managed egress, 5-hour window",
      unit: "GB",
      adminDescription:
        "Rolling 5-hour managed data-transfer allowance for project file downloads, project network egress, and similar metered egress.",
      userDescription:
        "Managed data-transfer allowance over a rolling 5-hour window.",
    },
    egress_7d_bytes: {
      label: "Managed egress, 7-day window",
      unit: "GB",
      adminDescription:
        "Rolling 7-day managed data-transfer allowance for project file downloads, project network egress, and similar metered egress.",
      userDescription:
        "Managed data-transfer allowance over a rolling 7-day window.",
    },
    control_plane_egress_5h_bytes: {
      label: "Account control traffic, 5-hour window",
      unit: "GB",
      adminDescription:
        "Rolling 5-hour limit on browser control-plane traffic (the account's own browser sessions). Over it, new browser sessions are blocked; the CLI is not counted. Unset uses the site default.",
      userDescription:
        "Browser control traffic allowance over a rolling 5-hour window.",
    },
    control_plane_egress_7d_bytes: {
      label: "Account control traffic, 7-day window",
      unit: "GB",
      adminDescription:
        "Rolling 7-day limit on browser control-plane traffic (the account's own browser sessions). Over it, new browser sessions are blocked; the CLI is not counted. Unset uses the site default.",
      userDescription:
        "Browser control traffic allowance over a rolling 7-day window.",
    },
    cpu_5h_seconds: {
      label: "Managed CPU, 5-hour window",
      unit: "CPU-hours",
      adminDescription:
        "Rolling 5-hour CPU budget. Once this account is over the budget, starting another project is blocked until the window frees up.",
      userDescription:
        "Managed compute allowance over a rolling 5-hour window.",
    },
    cpu_7d_seconds: {
      label: "Managed CPU, 7-day window",
      unit: "CPU-hours",
      adminDescription:
        "Rolling 7-day CPU budget. Once this account is over the budget, starting another project is blocked until the window frees up.",
      userDescription: "Managed compute allowance over a rolling 7-day window.",
    },
    credit_spend_limit_5h_usd: {
      label: "Postpay host spend, 5-hour window",
      unit: "USD",
      adminDescription:
        "Fixed account 5-hour postpaid dedicated-host spend limit.",
      userDescription:
        "Postpaid dedicated-host spend limit over your current 5-hour window.",
    },
    credit_spend_limit_7d_usd: {
      label: "Postpay host spend, 7-day window",
      unit: "USD",
      adminDescription:
        "Fixed account 7-day postpaid dedicated-host spend limit.",
      userDescription:
        "Postpaid dedicated-host spend limit over your current 7-day window.",
    },
    prepaid_host_usage_limit_5h_usd: {
      label: "Prepay host spend, 5-hour window",
      unit: "USD",
      adminDescription:
        "Fixed account 5-hour dedicated-host spend limit when spending from this account's prepaid balance.",
      userDescription:
        "Prepaid dedicated-host spend limit over your current 5-hour window.",
    },
    prepaid_host_usage_limit_7d_usd: {
      label: "Prepay host spend, 7-day window",
      unit: "USD",
      adminDescription:
        "Fixed account 7-day dedicated-host spend limit when spending from this account's prepaid balance.",
      userDescription:
        "Prepaid dedicated-host spend limit over your current 7-day window.",
    },
    notification_email_send_limit_5h: {
      label: "Notification email sends, 5-hour window",
      unit: "emails",
      adminDescription:
        "Rolling 5-hour limit on user-triggered notification emails caused by this account. System, security, and billing-critical email is not charged to this limit.",
      userDescription:
        "Notification emails this account can cause over a rolling 5-hour window.",
    },
    notification_email_send_limit_7d: {
      label: "Notification email sends, 7-day window",
      unit: "emails",
      adminDescription:
        "Rolling 7-day limit on user-triggered notification emails caused by this account. System, security, and billing-critical email is not charged to this limit.",
      userDescription:
        "Notification emails this account can cause over a rolling 7-day window.",
    },
    acp_max_queued_per_account: {
      label: "ACP queued turns per account",
      unit: "turns",
      adminDescription:
        "Maximum queued durable Codex/ACP turns this account may have across projects before new turns are rejected.",
      userDescription:
        "Maximum queued durable Codex/ACP turns across your projects.",
    },
    acp_max_queued_per_thread: {
      label: "ACP queued turns per thread",
      unit: "turns",
      adminDescription:
        "Maximum queued durable Codex/ACP turns allowed in a single chat thread before new turns are rejected.",
      userDescription:
        "Maximum queued durable Codex/ACP turns in a single thread.",
    },
    acp_max_running_per_account: {
      label: "ACP running turns per account",
      unit: "turns",
      adminDescription:
        "Maximum concurrently running durable Codex/ACP turns this account may have across projects.",
      userDescription:
        "Maximum concurrently running durable Codex/ACP turns across your projects.",
    },
    acp_max_running_per_project: {
      label: "ACP running turns per project",
      unit: "turns",
      adminDescription:
        "Maximum concurrently running durable Codex/ACP turns allowed for one project.",
      userDescription:
        "Maximum concurrently running durable Codex/ACP turns in one project.",
    },
    acp_max_active_automations_per_project: {
      label: "Active sensors per project",
      unit: "sensors",
      adminDescription:
        "Maximum approved, running agent sensors (scheduled scripts that can wake an agent) in one project. 0 disables sensors.",
      userDescription: "Maximum active agent sensors in one project.",
    },
    sensor_min_interval_minutes: {
      label: "Sensor minimum interval",
      unit: "minutes",
      adminDescription:
        "Shortest time between runs of one agent sensor. Unset: 15 minutes.",
      userDescription: "Shortest time between runs of one agent sensor.",
    },
    sensor_max_wakes_per_day: {
      label: "Sensor wakes per day",
      unit: "wakes",
      adminDescription:
        "Most agent turns all of one account's sensors and watchers may start in any 24 hours; each wake starts a paid agent turn, and each sensor may set a lower limit of its own. Unset: 100.",
      userDescription:
        "Most agent turns your sensors and watchers may start in any 24 hours.",
    },
    sensor_max_active_watchers: {
      label: "Active watchers per account",
      unit: "watchers",
      adminDescription:
        "Most built-in watchers (one-shot checks such as CI, file and exit watchers) all of one account's agents may have active at once. Unset: 5. Reminders (`sensor watch at`) are not counted here: they check nothing until they fire, so each account may have up to 200 pending (50 per agent), and each wake they cause counts against the wakes per 24 hours like any other.",
      userDescription:
        "Most watchers all of your agents may have active at once (reminders are counted separately).",
    },
    sensor_max_active_watchers_per_agent: {
      label: "Active watchers per agent",
      unit: "watchers",
      adminDescription:
        "Most built-in watchers one agent may have active at once, so a busy agent cannot use up the account's watchers. Unset: no separate limit (the account limit applies). Reminders are counted separately (50 pending per agent).",
      userDescription:
        "Most watchers one of your agents may have active at once.",
    },
    agent_memory_max_notes: {
      label: "Agent memory notes per account",
      unit: "notes",
      adminDescription:
        "Most agent memory notes one account may keep, in all namespaces and every agent's own scope together. Unset: 2000. Each namespace still holds at most 500 notes and each agent's own scope 100: those bound what one search reads.",
      userDescription: "Most agent memory notes your account may keep in all.",
    },
    agent_memory_max_mb: {
      label: "Agent memory size per account",
      unit: "MB",
      adminDescription:
        "Most agent memory one account may keep, in megabytes of note text. Unset: 8.",
      userDescription: "Most agent memory your account may keep.",
    },
    cloud_home_max_volumes: {
      label: "VM cloud drives per account",
      unit: "drives",
      adminDescription: `Most cloud drives (a VM's /home in cloud storage) that one account may have, also of stopped VMs. Unset: ${CLOUD_HOME_DEFAULT_LIMITS.cloud_home_max_volumes}. A lower limit deletes none.`,
      userDescription: "Most cloud drives that your VMs may have in all.",
    },
    cloud_home_max_gb: {
      label: "Size of a VM cloud drive",
      unit: "GB",
      adminDescription: `Most that the files in the /home of one VM may use on its disk, if it is saved to a cloud drive. Unset: ${CLOUD_HOME_DEFAULT_LIMITS.cloud_home_max_gb}. Above it, /home isn't saved while the VM runs. It is still saved when the VM is stopped.`,
      userDescription:
        "Most that /home of one VM may use. Above it, it is saved only when the VM is stopped.",
    },
    blob_account_total_bytes: {
      label: "Blob storage per account",
      unit: "GB",
      adminDescription:
        "Maximum active blob storage attributed to this account across direct uploads, generated images, notebook outputs, and project-scoped blob uploads.",
      userDescription: "Maximum blob storage attributed to your account.",
    },
    blob_account_count: {
      label: "Blob count per account",
      unit: "blobs",
      adminDescription:
        "Maximum number of active blobs attributed to this account.",
      userDescription: "Maximum number of blobs attributed to your account.",
    },
    blob_project_total_bytes: {
      label: "Blob storage per project",
      unit: "GB",
      adminDescription:
        "Maximum active blob storage attributed to any one project whose usage is sponsored by this account.",
      userDescription: "Maximum blob storage in any one project.",
    },
    blob_project_count: {
      label: "Blob count per project",
      unit: "blobs",
      adminDescription:
        "Maximum number of active blobs attributed to any one project whose usage is sponsored by this account.",
      userDescription: "Maximum number of blobs in any one project.",
    },
    rootfs_count: {
      label: "Root filesystems",
      unit: "rootfs",
      adminDescription:
        "Maximum number of active user-created RootFS catalog entries this account may own.",
      userDescription:
        "Maximum number of active root filesystems this account may own.",
    },
    rootfs_total_storage_gb: {
      label: "RootFS total storage",
      unit: "GB",
      adminDescription:
        "Maximum total stored RootFS data this account may own across active user-created root filesystems.",
      userDescription:
        "Maximum total stored RootFS data across root filesystems you own.",
    },
    rootfs_max_storage_gb: {
      label: "RootFS per-image storage",
      unit: "GB",
      adminDescription:
        "Maximum stored size of any one user-created RootFS image owned by this account.",
      userDescription: "Maximum stored size of any one root filesystem.",
    },
    rootfs_oci_images: {
      label: "Remote OCI RootFS images",
      unit: "boolean",
      adminDescription:
        "Whether this account may create or select arbitrary remote OCI images outside the managed/official RootFS catalog.",
      userDescription:
        "Whether arbitrary remote OCI root filesystem images are enabled.",
    },
  },
} as const;
