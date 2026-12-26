/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import getPool, { type PoolClient } from "@cocalc/database/pool";
import { v4 as uuid } from "uuid";
import type {
  AccountEntitlementOverride,
  AccountFeatureOverrides,
  AccountUsageLimitOverrides,
  AiLimitOverrides,
  DedicatedHostPolicyOverrides,
  MembershipEntitlements,
  MembershipResolution,
  MembershipUsageLimits,
  NumericLimitRule,
  ProjectDefaultOverrides,
} from "@cocalc/conat/hub/api/purchases";
import { normalizeMembershipEffectiveLimits } from "./effective-limits";
import { CLOUD_HOME_DEFAULT_LIMITS } from "@cocalc/util/cloud-home-limits";
import { MEMBERSHIP_ENTITLEMENT_OVERRIDE_DESCRIPTIONS } from "@cocalc/util/membership-entitlement-overrides";

export type AccountEntitlementOverrideInput = Omit<
  Partial<AccountEntitlementOverride>,
  "account_id" | "updated_by" | "updated_at"
>;

const NUMERIC_RULE_MODES = new Set(["minimum", "maximum", "set"]);
const FEATURE_KEYS = new Set<keyof AccountFeatureOverrides>([
  "create_hosts",
  "exam_mode",
  "bandwidth_relay_abuse_exempt",
  "cryptomining_abuse_exempt",
]);
const PROJECT_DEFAULT_KEYS = [
  "disk_quota",
  "memory",
  "memory_request",
] as const satisfies readonly (keyof ProjectDefaultOverrides)[];
const PROJECT_DEFAULT_KEY_SET = new Set<string>(PROJECT_DEFAULT_KEYS);
const AI_LIMIT_KEYS = [
  "units_5h",
  "units_7d",
] as const satisfies readonly (keyof AiLimitOverrides)[];
const AI_LIMIT_KEY_SET = new Set<string>(AI_LIMIT_KEYS);
const NUMERIC_USAGE_LIMIT_KEYS = new Set<keyof MembershipUsageLimits>([
  "shared_compute_priority",
  "browser_idle_timeout_seconds",
  "total_storage_soft_bytes",
  "total_storage_hard_bytes",
  "max_projects",
  "max_named_agents",
  "max_agent_network_members",
  "max_sponsored_running_projects",
  "max_snapshots_per_project",
  "max_backups_per_project",
  "egress_5h_bytes",
  "egress_7d_bytes",
  "control_plane_egress_5h_bytes",
  "control_plane_egress_7d_bytes",
  "cpu_5h_seconds",
  "cpu_7d_seconds",
  "credit_spend_limit_5h_usd",
  "credit_spend_limit_7d_usd",
  "prepaid_host_usage_limit_5h_usd",
  "prepaid_host_usage_limit_7d_usd",
  "notification_email_send_limit_5h",
  "notification_email_send_limit_7d",
  "invite_email_daily_count",
  "invite_email_hourly_count",
  "invite_email_recipients_per_batch",
  "direct_message_requests_per_day",
  "direct_message_request_recipients_per_day",
  "invite_email_pending_per_project",
  "invite_email_pending_per_course",
  "invite_email_resend_cooldown_minutes",
  "invite_email_custom_message_max_chars",
  "project_max_collaborators_and_pending_invites",
  "course_max_students_and_pending_invites",
  "acp_max_queued_per_account",
  "acp_max_queued_per_thread",
  "acp_max_running_per_account",
  "acp_max_running_per_project",
  "acp_max_active_automations_per_project",
  "sensor_min_interval_minutes",
  "sensor_max_wakes_per_day",
  "sensor_max_active_watchers",
  "sensor_max_active_watchers_per_agent",
  "agent_memory_max_notes",
  "agent_memory_max_mb",
  "cloud_home_max_volumes",
  "cloud_home_max_gb",
  "blob_account_total_bytes",
  "blob_account_count",
  "blob_project_total_bytes",
  "blob_project_count",
  "rootfs_count",
  "rootfs_total_storage_gb",
  "rootfs_max_storage_gb",
]);
const USAGE_ENUM_VALUES = {
  egress_policy: new Set([
    "metered-shared-hosts",
    "all-shared-hosts",
    "disabled",
  ]),
  dedicated_host_egress_policy: new Set([
    "tier-capped",
    "meter-and-bill",
    "disabled",
  ]),
} as const;
const DEDICATED_HOST_FUNDING_MODES = new Set([
  "account-prepaid",
  "account-postpaid",
  "site-funded",
]);

interface OverrideEffectField {
  section:
    | "project_defaults"
    | "ai_limits"
    | "usage_limits"
    | "dedicated_hosts";
  key: string;
  label: string;
  unit: string;
  fromStored?: (value: number) => number;
}

const OVERRIDE_EFFECT_FIELDS = [
  {
    section: "project_defaults",
    key: "disk_quota",
    ...MEMBERSHIP_ENTITLEMENT_OVERRIDE_DESCRIPTIONS.project_defaults.disk_quota,
  },
  {
    section: "project_defaults",
    key: "memory",
    ...MEMBERSHIP_ENTITLEMENT_OVERRIDE_DESCRIPTIONS.project_defaults.memory,
  },
  {
    section: "project_defaults",
    key: "memory_request",
    ...MEMBERSHIP_ENTITLEMENT_OVERRIDE_DESCRIPTIONS.project_defaults
      .memory_request,
  },
  {
    section: "ai_limits",
    key: "units_5h",
    ...MEMBERSHIP_ENTITLEMENT_OVERRIDE_DESCRIPTIONS.ai_limits.units_5h,
  },
  {
    section: "ai_limits",
    key: "units_7d",
    ...MEMBERSHIP_ENTITLEMENT_OVERRIDE_DESCRIPTIONS.ai_limits.units_7d,
  },
  {
    section: "usage_limits",
    key: "browser_idle_timeout_seconds",
    ...MEMBERSHIP_ENTITLEMENT_OVERRIDE_DESCRIPTIONS.usage_limits
      .browser_idle_timeout_seconds,
  },
  {
    section: "usage_limits",
    key: "total_storage_soft_bytes",
    ...MEMBERSHIP_ENTITLEMENT_OVERRIDE_DESCRIPTIONS.usage_limits
      .total_storage_soft_bytes,
    fromStored: (value: number) => value / 1_000_000_000,
  },
  {
    section: "usage_limits",
    key: "total_storage_hard_bytes",
    ...MEMBERSHIP_ENTITLEMENT_OVERRIDE_DESCRIPTIONS.usage_limits
      .total_storage_hard_bytes,
    fromStored: (value: number) => value / 1_000_000_000,
  },
  {
    section: "usage_limits",
    key: "max_projects",
    ...MEMBERSHIP_ENTITLEMENT_OVERRIDE_DESCRIPTIONS.usage_limits.max_projects,
  },
  {
    section: "usage_limits",
    key: "max_named_agents",
    ...MEMBERSHIP_ENTITLEMENT_OVERRIDE_DESCRIPTIONS.usage_limits
      .max_named_agents,
  },
  {
    section: "usage_limits",
    key: "max_agent_network_members",
    ...MEMBERSHIP_ENTITLEMENT_OVERRIDE_DESCRIPTIONS.usage_limits
      .max_agent_network_members,
  },
  {
    section: "usage_limits",
    key: "max_sponsored_running_projects",
    ...MEMBERSHIP_ENTITLEMENT_OVERRIDE_DESCRIPTIONS.usage_limits
      .max_sponsored_running_projects,
  },
  {
    section: "usage_limits",
    key: "max_snapshots_per_project",
    ...MEMBERSHIP_ENTITLEMENT_OVERRIDE_DESCRIPTIONS.usage_limits
      .max_snapshots_per_project,
  },
  {
    section: "usage_limits",
    key: "max_backups_per_project",
    ...MEMBERSHIP_ENTITLEMENT_OVERRIDE_DESCRIPTIONS.usage_limits
      .max_backups_per_project,
  },
  {
    section: "usage_limits",
    key: "egress_5h_bytes",
    ...MEMBERSHIP_ENTITLEMENT_OVERRIDE_DESCRIPTIONS.usage_limits
      .egress_5h_bytes,
    fromStored: (value: number) => value / 1_000_000_000,
  },
  {
    section: "usage_limits",
    key: "egress_7d_bytes",
    ...MEMBERSHIP_ENTITLEMENT_OVERRIDE_DESCRIPTIONS.usage_limits
      .egress_7d_bytes,
    fromStored: (value: number) => value / 1_000_000_000,
  },
  {
    section: "usage_limits",
    key: "control_plane_egress_5h_bytes",
    ...MEMBERSHIP_ENTITLEMENT_OVERRIDE_DESCRIPTIONS.usage_limits
      .control_plane_egress_5h_bytes,
    fromStored: (value: number) => value / 1_000_000_000,
  },
  {
    section: "usage_limits",
    key: "control_plane_egress_7d_bytes",
    ...MEMBERSHIP_ENTITLEMENT_OVERRIDE_DESCRIPTIONS.usage_limits
      .control_plane_egress_7d_bytes,
    fromStored: (value: number) => value / 1_000_000_000,
  },
  {
    section: "usage_limits",
    key: "cpu_5h_seconds",
    ...MEMBERSHIP_ENTITLEMENT_OVERRIDE_DESCRIPTIONS.usage_limits.cpu_5h_seconds,
    fromStored: (value: number) => value / 3600,
  },
  {
    section: "usage_limits",
    key: "cpu_7d_seconds",
    ...MEMBERSHIP_ENTITLEMENT_OVERRIDE_DESCRIPTIONS.usage_limits.cpu_7d_seconds,
    fromStored: (value: number) => value / 3600,
  },
  {
    section: "usage_limits",
    key: "credit_spend_limit_5h_usd",
    ...MEMBERSHIP_ENTITLEMENT_OVERRIDE_DESCRIPTIONS.usage_limits
      .credit_spend_limit_5h_usd,
  },
  {
    section: "usage_limits",
    key: "credit_spend_limit_7d_usd",
    ...MEMBERSHIP_ENTITLEMENT_OVERRIDE_DESCRIPTIONS.usage_limits
      .credit_spend_limit_7d_usd,
  },
  {
    section: "usage_limits",
    key: "prepaid_host_usage_limit_5h_usd",
    ...MEMBERSHIP_ENTITLEMENT_OVERRIDE_DESCRIPTIONS.usage_limits
      .prepaid_host_usage_limit_5h_usd,
  },
  {
    section: "usage_limits",
    key: "prepaid_host_usage_limit_7d_usd",
    ...MEMBERSHIP_ENTITLEMENT_OVERRIDE_DESCRIPTIONS.usage_limits
      .prepaid_host_usage_limit_7d_usd,
  },
  {
    section: "usage_limits",
    key: "notification_email_send_limit_5h",
    ...MEMBERSHIP_ENTITLEMENT_OVERRIDE_DESCRIPTIONS.usage_limits
      .notification_email_send_limit_5h,
  },
  {
    section: "usage_limits",
    key: "notification_email_send_limit_7d",
    ...MEMBERSHIP_ENTITLEMENT_OVERRIDE_DESCRIPTIONS.usage_limits
      .notification_email_send_limit_7d,
  },
  {
    section: "usage_limits",
    key: "acp_max_queued_per_account",
    ...MEMBERSHIP_ENTITLEMENT_OVERRIDE_DESCRIPTIONS.usage_limits
      .acp_max_queued_per_account,
  },
  {
    section: "usage_limits",
    key: "acp_max_queued_per_thread",
    ...MEMBERSHIP_ENTITLEMENT_OVERRIDE_DESCRIPTIONS.usage_limits
      .acp_max_queued_per_thread,
  },
  {
    section: "usage_limits",
    key: "acp_max_running_per_account",
    ...MEMBERSHIP_ENTITLEMENT_OVERRIDE_DESCRIPTIONS.usage_limits
      .acp_max_running_per_account,
  },
  {
    section: "usage_limits",
    key: "acp_max_running_per_project",
    ...MEMBERSHIP_ENTITLEMENT_OVERRIDE_DESCRIPTIONS.usage_limits
      .acp_max_running_per_project,
  },
  {
    section: "usage_limits",
    key: "acp_max_active_automations_per_project",
    ...MEMBERSHIP_ENTITLEMENT_OVERRIDE_DESCRIPTIONS.usage_limits
      .acp_max_active_automations_per_project,
  },
  {
    section: "usage_limits",
    key: "sensor_min_interval_minutes",
    ...MEMBERSHIP_ENTITLEMENT_OVERRIDE_DESCRIPTIONS.usage_limits
      .sensor_min_interval_minutes,
  },
  {
    section: "usage_limits",
    key: "sensor_max_wakes_per_day",
    ...MEMBERSHIP_ENTITLEMENT_OVERRIDE_DESCRIPTIONS.usage_limits
      .sensor_max_wakes_per_day,
  },
  {
    section: "usage_limits",
    key: "sensor_max_active_watchers",
    ...MEMBERSHIP_ENTITLEMENT_OVERRIDE_DESCRIPTIONS.usage_limits
      .sensor_max_active_watchers,
  },
  {
    section: "usage_limits",
    key: "sensor_max_active_watchers_per_agent",
    ...MEMBERSHIP_ENTITLEMENT_OVERRIDE_DESCRIPTIONS.usage_limits
      .sensor_max_active_watchers_per_agent,
  },
  {
    section: "usage_limits",
    key: "agent_memory_max_notes",
    ...MEMBERSHIP_ENTITLEMENT_OVERRIDE_DESCRIPTIONS.usage_limits
      .agent_memory_max_notes,
  },
  {
    section: "usage_limits",
    key: "agent_memory_max_mb",
    ...MEMBERSHIP_ENTITLEMENT_OVERRIDE_DESCRIPTIONS.usage_limits
      .agent_memory_max_mb,
  },
  {
    section: "usage_limits",
    key: "cloud_home_max_volumes",
    ...MEMBERSHIP_ENTITLEMENT_OVERRIDE_DESCRIPTIONS.usage_limits
      .cloud_home_max_volumes,
  },
  {
    section: "usage_limits",
    key: "cloud_home_max_gb",
    ...MEMBERSHIP_ENTITLEMENT_OVERRIDE_DESCRIPTIONS.usage_limits
      .cloud_home_max_gb,
  },
  {
    section: "usage_limits",
    key: "blob_account_total_bytes",
    ...MEMBERSHIP_ENTITLEMENT_OVERRIDE_DESCRIPTIONS.usage_limits
      .blob_account_total_bytes,
    fromStored: (value: number) => value / 1_000_000_000,
  },
  {
    section: "usage_limits",
    key: "blob_account_count",
    ...MEMBERSHIP_ENTITLEMENT_OVERRIDE_DESCRIPTIONS.usage_limits
      .blob_account_count,
  },
  {
    section: "usage_limits",
    key: "blob_project_total_bytes",
    ...MEMBERSHIP_ENTITLEMENT_OVERRIDE_DESCRIPTIONS.usage_limits
      .blob_project_total_bytes,
    fromStored: (value: number) => value / 1_000_000_000,
  },
  {
    section: "usage_limits",
    key: "blob_project_count",
    ...MEMBERSHIP_ENTITLEMENT_OVERRIDE_DESCRIPTIONS.usage_limits
      .blob_project_count,
  },
  {
    section: "usage_limits",
    key: "rootfs_count",
    ...MEMBERSHIP_ENTITLEMENT_OVERRIDE_DESCRIPTIONS.usage_limits.rootfs_count,
  },
  {
    section: "usage_limits",
    key: "rootfs_total_storage_gb",
    ...MEMBERSHIP_ENTITLEMENT_OVERRIDE_DESCRIPTIONS.usage_limits
      .rootfs_total_storage_gb,
  },
  {
    section: "usage_limits",
    key: "rootfs_max_storage_gb",
    ...MEMBERSHIP_ENTITLEMENT_OVERRIDE_DESCRIPTIONS.usage_limits
      .rootfs_max_storage_gb,
  },
] as const satisfies readonly OverrideEffectField[];

function isObject(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function normalizeNumericRule(
  value: unknown,
  path: string,
): NumericLimitRule | undefined {
  if (value == null) return undefined;
  if (!isObject(value)) {
    throw Error(`${path} must be a numeric limit rule`);
  }
  const mode = value.mode;
  const ruleValue = value.value;
  if (typeof mode !== "string" || !NUMERIC_RULE_MODES.has(mode)) {
    throw Error(`${path}.mode must be minimum, maximum, or set`);
  }
  if (
    typeof ruleValue !== "number" ||
    !Number.isFinite(ruleValue) ||
    ruleValue < 0
  ) {
    throw Error(`${path}.value must be a nonnegative finite number`);
  }
  return {
    mode: mode as NumericLimitRule["mode"],
    value: ruleValue,
  };
}

function normalizeEnumOverride<T extends string>({
  value,
  allowed,
  path,
}: {
  value: unknown;
  allowed: Set<string>;
  path: string;
}): { mode: "set"; value: T } | undefined {
  if (value == null) return undefined;
  if (!isObject(value)) {
    throw Error(`${path} must be an enum override`);
  }
  if (value.mode !== "set") {
    throw Error(`${path}.mode must be set`);
  }
  if (typeof value.value !== "string" || !allowed.has(value.value)) {
    throw Error(`${path}.value is not valid`);
  }
  return { mode: "set", value: value.value as T };
}

function assertNoUnknownKeys(
  value: Record<string, unknown>,
  allowed: Set<string>,
  path: string,
) {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw Error(`${path}.${key} is not a supported override key`);
    }
  }
}

function normalizeFeatures(
  value: unknown,
): AccountFeatureOverrides | undefined {
  if (value == null) return undefined;
  if (!isObject(value)) throw Error("features must be an object");
  assertNoUnknownKeys(value, FEATURE_KEYS as Set<string>, "features");
  const features: AccountFeatureOverrides = {};
  if (value.create_hosts != null) {
    if (typeof value.create_hosts !== "boolean") {
      throw Error("features.create_hosts must be a boolean");
    }
    features.create_hosts = value.create_hosts;
  }
  if (value.exam_mode != null) {
    if (typeof value.exam_mode !== "boolean") {
      throw Error("features.exam_mode must be a boolean");
    }
    features.exam_mode = value.exam_mode;
  }
  if (value.bandwidth_relay_abuse_exempt != null) {
    if (typeof value.bandwidth_relay_abuse_exempt !== "boolean") {
      throw Error("features.bandwidth_relay_abuse_exempt must be a boolean");
    }
    features.bandwidth_relay_abuse_exempt = value.bandwidth_relay_abuse_exempt;
  }
  if (value.cryptomining_abuse_exempt != null) {
    if (typeof value.cryptomining_abuse_exempt !== "boolean") {
      throw Error("features.cryptomining_abuse_exempt must be a boolean");
    }
    features.cryptomining_abuse_exempt = value.cryptomining_abuse_exempt;
  }
  return features;
}

function normalizeProjectDefaults(
  value: unknown,
): ProjectDefaultOverrides | undefined {
  if (value == null) return undefined;
  if (!isObject(value)) throw Error("project_defaults must be an object");
  assertNoUnknownKeys(value, PROJECT_DEFAULT_KEY_SET, "project_defaults");
  const projectDefaults: ProjectDefaultOverrides = {};
  for (const key of PROJECT_DEFAULT_KEYS) {
    const rule = normalizeNumericRule(value[key], `project_defaults.${key}`);
    if (rule) {
      projectDefaults[key] = rule;
    }
  }
  return projectDefaults;
}

function normalizeAiLimits(value: unknown): AiLimitOverrides | undefined {
  if (value == null) return undefined;
  if (!isObject(value)) throw Error("ai_limits must be an object");
  assertNoUnknownKeys(value, AI_LIMIT_KEY_SET, "ai_limits");
  const aiLimits: AiLimitOverrides = {};
  for (const key of AI_LIMIT_KEYS) {
    const rule = normalizeNumericRule(value[key], `ai_limits.${key}`);
    if (rule) {
      aiLimits[key] = rule;
    }
  }
  return aiLimits;
}

// Usage limits that no longer exist. Stored overrides may still contain them:
// they are dropped rather than refused, so those overrides keep loading.
const RETIRED_USAGE_LIMIT_KEYS = new Set([
  "acp_max_created_5h_per_account",
  "acp_max_created_7d_per_account",
]);

function normalizeUsageLimits(
  raw: unknown,
): AccountUsageLimitOverrides | undefined {
  if (raw == null) return undefined;
  if (!isObject(raw)) throw Error("usage_limits must be an object");
  const value = Object.fromEntries(
    Object.entries(raw).filter(([key]) => !RETIRED_USAGE_LIMIT_KEYS.has(key)),
  );
  assertNoUnknownKeys(
    value,
    new Set([
      ...NUMERIC_USAGE_LIMIT_KEYS,
      ...Object.keys(USAGE_ENUM_VALUES),
    ]) as Set<string>,
    "usage_limits",
  );
  const usageLimits: AccountUsageLimitOverrides = {};
  for (const key of NUMERIC_USAGE_LIMIT_KEYS) {
    const rule = normalizeNumericRule(value[key], `usage_limits.${key}`);
    if (rule) {
      (usageLimits as Record<string, NumericLimitRule>)[key] = rule;
    }
  }
  usageLimits.egress_policy = normalizeEnumOverride({
    value: value.egress_policy,
    allowed: USAGE_ENUM_VALUES.egress_policy,
    path: "usage_limits.egress_policy",
  });
  usageLimits.dedicated_host_egress_policy = normalizeEnumOverride({
    value: value.dedicated_host_egress_policy,
    allowed: USAGE_ENUM_VALUES.dedicated_host_egress_policy,
    path: "usage_limits.dedicated_host_egress_policy",
  });
  return usageLimits;
}

function normalizeDedicatedHosts(
  value: unknown,
): DedicatedHostPolicyOverrides | undefined {
  if (value == null) return undefined;
  if (!isObject(value)) throw Error("dedicated_hosts must be an object");
  assertNoUnknownKeys(value, new Set(["funding_mode"]), "dedicated_hosts");
  return {
    funding_mode: normalizeEnumOverride({
      value: value.funding_mode,
      allowed: DEDICATED_HOST_FUNDING_MODES,
      path: "dedicated_hosts.funding_mode",
    }),
  };
}

function emptyToUndefined<T extends object>(
  value: T | undefined,
): T | undefined {
  return value && Object.keys(value).length > 0 ? value : undefined;
}

export function normalizeAccountEntitlementOverride(
  row: unknown,
): AccountEntitlementOverride | undefined {
  if (row == null) return undefined;
  if (!isObject(row)) {
    throw Error("account entitlement override must be an object");
  }
  const account_id = row.account_id;
  const updated_by = row.updated_by;
  if (typeof account_id !== "string" || account_id.length === 0) {
    throw Error("account_id is required");
  }
  if (typeof updated_by !== "string" || updated_by.length === 0) {
    throw Error("updated_by is required");
  }
  return {
    account_id,
    enabled: row.enabled !== false,
    features: emptyToUndefined(normalizeFeatures(row.features)),
    project_defaults: emptyToUndefined(
      normalizeProjectDefaults(row.project_defaults),
    ),
    ai_limits: emptyToUndefined(normalizeAiLimits(row.ai_limits)),
    usage_limits: emptyToUndefined(normalizeUsageLimits(row.usage_limits)),
    dedicated_hosts: emptyToUndefined(
      normalizeDedicatedHosts(row.dedicated_hosts),
    ),
    reason: typeof row.reason === "string" ? row.reason : null,
    expires_at:
      (row.expires_at as AccountEntitlementOverride["expires_at"]) ?? null,
    updated_by,
    updated_at:
      (row.updated_at as AccountEntitlementOverride["updated_at"]) ??
      new Date().toISOString(),
  };
}

export async function getActiveAccountEntitlementOverride(
  account_id: string,
  client?: PoolClient,
): Promise<AccountEntitlementOverride | undefined> {
  const pool = client ?? getPool();
  try {
    const { rows } = await pool.query(
      `SELECT account_id, enabled, features, project_defaults, ai_limits,
              usage_limits, dedicated_hosts, reason, expires_at, updated_by,
              updated_at
         FROM account_entitlement_overrides
        WHERE account_id=$1
          AND enabled IS TRUE
          AND (expires_at IS NULL OR expires_at > NOW())
        LIMIT 1`,
      [account_id],
    );
    return normalizeAccountEntitlementOverride(rows[0]);
  } catch (err) {
    if ((err as { code?: string })?.code === "42P01") {
      return undefined;
    }
    throw err;
  }
}

export async function getAccountEntitlementOverrideLocal(
  account_id: string,
  client?: PoolClient,
): Promise<AccountEntitlementOverride | undefined> {
  const pool = client ?? getPool();
  const { rows } = await pool.query(
    `SELECT account_id, enabled, features, project_defaults, ai_limits,
            usage_limits, dedicated_hosts, reason, expires_at, updated_by,
            updated_at
       FROM account_entitlement_overrides
      WHERE account_id=$1`,
    [account_id],
  );
  return normalizeAccountEntitlementOverride(rows[0]);
}

function requireOverrideReason(reason?: string | null): string {
  const trimmed = `${reason ?? ""}`.trim();
  if (!trimmed) {
    throw Error("reason is required");
  }
  return trimmed;
}

export async function setAccountEntitlementOverrideLocal({
  account_id,
  actor_account_id,
  override,
  reason,
}: {
  account_id: string;
  actor_account_id: string;
  override: AccountEntitlementOverrideInput;
  reason: string;
}): Promise<AccountEntitlementOverride> {
  const finalReason = requireOverrideReason(reason);
  const updated_at = new Date();
  const normalized = normalizeAccountEntitlementOverride({
    account_id,
    enabled: override.enabled ?? true,
    features: override.features ?? {},
    project_defaults: override.project_defaults ?? {},
    ai_limits: override.ai_limits ?? {},
    usage_limits: override.usage_limits ?? {},
    dedicated_hosts: override.dedicated_hosts ?? {},
    reason: finalReason,
    expires_at: override.expires_at ?? null,
    updated_by: actor_account_id,
    updated_at,
  })!;
  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const oldValue = await getAccountEntitlementOverrideLocal(
      account_id,
      client,
    );
    const { rows } = await client.query(
      `INSERT INTO account_entitlement_overrides (
         account_id, enabled, features, project_defaults, ai_limits,
         usage_limits, dedicated_hosts, reason, expires_at, updated_by,
         updated_at
       )
       VALUES ($1,$2,$3::JSONB,$4::JSONB,$5::JSONB,$6::JSONB,$7::JSONB,$8,$9,$10,$11)
       ON CONFLICT (account_id)
       DO UPDATE SET
         enabled=EXCLUDED.enabled,
         features=EXCLUDED.features,
         project_defaults=EXCLUDED.project_defaults,
         ai_limits=EXCLUDED.ai_limits,
         usage_limits=EXCLUDED.usage_limits,
         dedicated_hosts=EXCLUDED.dedicated_hosts,
         reason=EXCLUDED.reason,
         expires_at=EXCLUDED.expires_at,
         updated_by=EXCLUDED.updated_by,
         updated_at=EXCLUDED.updated_at
       RETURNING account_id, enabled, features, project_defaults, ai_limits,
                 usage_limits, dedicated_hosts, reason, expires_at, updated_by,
                 updated_at`,
      [
        normalized.account_id,
        normalized.enabled,
        JSON.stringify(normalized.features ?? {}),
        JSON.stringify(normalized.project_defaults ?? {}),
        JSON.stringify(normalized.ai_limits ?? {}),
        JSON.stringify(normalized.usage_limits ?? {}),
        JSON.stringify(normalized.dedicated_hosts ?? {}),
        normalized.reason,
        normalized.expires_at ?? null,
        normalized.updated_by,
        normalized.updated_at,
      ],
    );
    const newValue = normalizeAccountEntitlementOverride(rows[0])!;
    await client.query(
      `INSERT INTO account_entitlement_override_events (
         id, account_id, action, old_value, new_value, reason,
         actor_account_id, created_at
       )
       VALUES ($1,$2,$3,$4::JSONB,$5::JSONB,$6,$7,NOW())`,
      [
        uuid(),
        account_id,
        "set",
        oldValue ? JSON.stringify(oldValue) : null,
        JSON.stringify(newValue),
        finalReason,
        actor_account_id,
      ],
    );
    await client.query("COMMIT");
    return newValue;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

export async function clearAccountEntitlementOverrideLocal({
  account_id,
  actor_account_id,
  reason,
}: {
  account_id: string;
  actor_account_id: string;
  reason: string;
}): Promise<void> {
  const finalReason = requireOverrideReason(reason);
  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const oldValue = await getAccountEntitlementOverrideLocal(
      account_id,
      client,
    );
    await client.query(
      `DELETE FROM account_entitlement_overrides WHERE account_id=$1`,
      [account_id],
    );
    await client.query(
      `INSERT INTO account_entitlement_override_events (
         id, account_id, action, old_value, new_value, reason,
         actor_account_id, created_at
       )
       VALUES ($1,$2,$3,$4::JSONB,$5::JSONB,$6,$7,NOW())`,
      [
        uuid(),
        account_id,
        "clear",
        oldValue ? JSON.stringify(oldValue) : null,
        null,
        finalReason,
        actor_account_id,
      ],
    );
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

function formatOverrideNumber(value: number): string {
  return Number.isInteger(value)
    ? `${value}`
    : value.toLocaleString(undefined, { maximumFractionDigits: 2 });
}

function formatOverrideRule(
  rule: NumericLimitRule,
  field: OverrideEffectField,
): string {
  const display = field.fromStored ? field.fromStored(rule.value) : rule.value;
  return `${rule.mode} ${formatOverrideNumber(display)} ${field.unit}`;
}

export function describeAccountEntitlementOverride(
  override?: AccountEntitlementOverride,
): string[] {
  if (!override) return [];
  const effects: string[] = [];
  for (const field of OVERRIDE_EFFECT_FIELDS) {
    const section = override[field.section] as
      | Record<string, NumericLimitRule | undefined>
      | undefined;
    const rule = section?.[field.key];
    if (rule) {
      effects.push(`${field.label}: ${formatOverrideRule(rule, field)}`);
    }
  }
  if (override.features?.create_hosts != null) {
    effects.push(
      `Dedicated host creation: ${
        override.features.create_hosts ? "allow" : "block"
      }`,
    );
  }
  if (override.features?.exam_mode != null) {
    effects.push(
      `Exam scratchpad hosts: ${
        override.features.exam_mode ? "allow" : "block"
      }`,
    );
  }
  if (override.features?.bandwidth_relay_abuse_exempt != null) {
    effects.push(
      `Bandwidth relay enforcement: ${
        override.features.bandwidth_relay_abuse_exempt ? "exempt" : "enforce"
      }`,
    );
  }
  if (override.features?.cryptomining_abuse_exempt != null) {
    effects.push(
      `Compute abuse enforcement: ${
        override.features.cryptomining_abuse_exempt ? "exempt" : "enforce"
      }`,
    );
  }
  if (override.dedicated_hosts?.funding_mode) {
    effects.push(
      `Account host billing mode: ${override.dedicated_hosts.funding_mode.value}`,
    );
  }
  return effects;
}

export function applyNumericLimitRule(
  base: number | undefined,
  rule?: NumericLimitRule,
): number | undefined {
  if (!rule) return base;
  if (base == null) return rule.value;
  switch (rule.mode) {
    case "minimum":
      return Math.max(base, rule.value);
    case "maximum":
      return Math.min(base, rule.value);
    case "set":
      return rule.value;
    default:
      return base;
  }
}

function numberFromUnknown(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function applyNumericRulesByKey(
  base: Record<string, unknown> | undefined,
  rules: Record<string, NumericLimitRule> | undefined,
): Record<string, unknown> | undefined {
  if (!base && !rules) return base;
  const result: Record<string, unknown> = { ...(base ?? {}) };
  for (const [key, rule] of Object.entries(rules ?? {})) {
    result[key] = applyNumericLimitRule(numberFromUnknown(result[key]), rule);
  }
  return result;
}

/** What an unset limit means, where a rule for one account is told apart from it.
 * Otherwise "at least 100" would lower a default of 200, and "at most 20" raise one of
 * 10: without a base, a rule's value is taken as it is. */
const DEFAULT_LIMITS: Partial<Record<keyof MembershipUsageLimits, number>> =
  CLOUD_HOME_DEFAULT_LIMITS;

function applyUsageLimitOverrides(
  base: MembershipUsageLimits | undefined,
  overrides: AccountUsageLimitOverrides | undefined,
): MembershipUsageLimits | undefined {
  if (!base && !overrides) return base;
  const result: MembershipUsageLimits = { ...(base ?? {}) };
  for (const key of NUMERIC_USAGE_LIMIT_KEYS) {
    const rule = overrides?.[key] as NumericLimitRule | undefined;
    if (rule) {
      (result as Record<string, number | undefined>)[key] =
        applyNumericLimitRule(
          numberFromUnknown((result as Record<string, unknown>)[key]) ??
            DEFAULT_LIMITS[key],
          rule,
        );
    }
  }
  if (overrides?.egress_policy) {
    result.egress_policy = overrides.egress_policy.value;
  }
  if (overrides?.dedicated_host_egress_policy) {
    result.dedicated_host_egress_policy =
      overrides.dedicated_host_egress_policy.value;
  }
  return normalizeMembershipEffectiveLimits(result);
}

export function applyAccountEntitlementOverride({
  membership,
  override,
}: {
  membership: MembershipResolution;
  override?: AccountEntitlementOverride;
}): MembershipResolution {
  if (!override) return membership;
  const baseEntitlements = membership.entitlements ?? {};
  const entitlements: MembershipEntitlements = {
    ...baseEntitlements,
    features: {
      ...(baseEntitlements.features ?? {}),
      ...(override.features ?? {}),
    },
    project_defaults: applyNumericRulesByKey(
      baseEntitlements.project_defaults,
      override.project_defaults as Record<string, NumericLimitRule> | undefined,
    ),
    ai_limits: applyNumericRulesByKey(
      baseEntitlements.ai_limits,
      override.ai_limits as Record<string, NumericLimitRule> | undefined,
    ),
  };
  const effective_limits = applyUsageLimitOverrides(
    membership.effective_limits ?? baseEntitlements.usage_limits,
    override.usage_limits,
  );
  entitlements.usage_limits = effective_limits;
  return {
    ...membership,
    entitlements,
    effective_limits,
  };
}
