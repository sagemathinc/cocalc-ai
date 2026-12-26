/*
 *  This file is part of CoCalc: Copyright © 2024 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/*
Admin UI for membership tiers.
*/

import {
  Alert,
  Button,
  Checkbox,
  Col,
  Collapse,
  Flex,
  Form,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
  Popover,
  Row,
  Select,
  Space,
  Switch,
  Table,
  Tag,
  Typography,
} from "antd";
import dayjs from "dayjs";
import { UI_COLORS } from "@cocalc/util/appearance-palette";
import "./membership-tiers.css";
import jsonic from "jsonic";
import { sortBy, pick } from "lodash";
import { useIntl } from "react-intl";

import { React } from "@cocalc/frontend/app-framework";
import {
  Icon,
  ErrorDisplay,
  TimeAgo,
  Tooltip,
} from "@cocalc/frontend/components";
import {
  FreshAuthModal,
  useFreshAuthAction,
} from "@cocalc/frontend/auth/fresh-auth";
import { JsonObjectEditor } from "@cocalc/frontend/components/json-object-editor";
import { labels } from "@cocalc/frontend/i18n";
import { webapp_client } from "@cocalc/frontend/webapp-client";
import type {
  AdminMembershipTierPayload,
  MembershipTierAdminOverview,
} from "@cocalc/conat/hub/api/purchases";
import { currency } from "@cocalc/util/misc";
import {
  applyMembershipTierTemplateFallbacks as applyTemplateFallbacks,
  membershipTierTemplates,
} from "@cocalc/util/membership-tier-templates";
import { cocalc_setup_profile } from "@cocalc/frontend/components/constants";
import { normalizeMembershipTierCourseAllowedDomains } from "@cocalc/util/membership-tier-domains";
import {
  analyzeMembershipTierPricingRisk,
  DEFAULT_MEMBERSHIP_TIER_PRICING_ASSUMPTIONS,
  MEMBERSHIP_TIER_PRICING_DAYS_PER_MONTH,
  MEMBERSHIP_TIER_PRICING_DAYS_PER_WEEK,
  MEMBERSHIP_TIER_PRICING_HOURS_PER_MONTH,
  normalizeMembershipTierPricingAssumptions,
  type MembershipTierPricingAssumptions,
  type MembershipTierPricingInput,
  type MembershipTierRiskSeverity,
} from "@cocalc/util/membership-tier-pricing-risk";
import { COLORS } from "@cocalc/util/theme";

const { Paragraph, Text } = Typography;
const { Panel: CollapsePanel } = Collapse;
const BYTES_PER_GB = 1000 * 1000 * 1000;
const SECONDS_PER_CPU_HOUR = 3600;
const REMOVED_PROJECT_DEFAULT_KEYS = [
  "cores",
  "cpu_shares",
  "mintime",
  "network",
  "member_host",
  "always_running",
  "ephemeral_state",
  "ephemeral_disk",
] as const;
// The built-in tiers for this site, which stored tiers inherit missing
// settings from (on CoCalc Star, a free tier without per-account limits).
const TIER_TEMPLATES = membershipTierTemplates(cocalc_setup_profile);

function applyMembershipTierTemplateFallbacks<
  T extends Parameters<typeof applyTemplateFallbacks>[0],
>(tier: T): T {
  return applyTemplateFallbacks(tier, TIER_TEMPLATES);
}

const MEMBERSHIP_TIER_EXPORT_TYPE = "cocalc.membership_tiers";
const MEMBERSHIP_TIER_EXPORT_VERSION = 1;
const TEMPLATE_KEYS = [
  "admin",
  "free",
  "basic",
  "standard",
  "student",
  "instructor",
  "pro",
] as const;

type TemplateKey = (typeof TEMPLATE_KEYS)[number];

function compactColumnTitle(label: string, title: string) {
  return (
    <Tooltip title={title}>
      <span style={{ cursor: "help" }}>{label}</span>
    </Tooltip>
  );
}

const GROUP_BOUNDARY = `2px solid ${UI_COLORS.border}`;

function groupBoundaryCell({
  left,
  right,
}: {
  left?: boolean;
  right?: boolean;
}) {
  return () => {
    const style: React.CSSProperties = {};
    if (left) style.borderLeft = GROUP_BOUNDARY;
    if (right) style.borderRight = GROUP_BOUNDARY;
    return { style };
  };
}

const groupLeftBoundaryCell = groupBoundaryCell({ left: true });
const groupRightBoundaryCell = groupBoundaryCell({ right: true });
const groupBothBoundaryCell = groupBoundaryCell({ left: true, right: true });

function visibilityCell(value: boolean | undefined) {
  return value ? (
    <Icon name="check" style={{ color: COLORS.BS_GREEN_D }} />
  ) : (
    ""
  );
}

function tableCurrency(value: unknown) {
  if (value == null) return "";
  const amount = Number(value);
  if (!Number.isFinite(amount)) return "";
  if (amount === 0) return "$0";
  return currency(amount, Number.isInteger(amount) ? 0 : 2);
}

type ExpectedUsageEstimateKey =
  | "aiUnits7d"
  | "egress7dGb"
  | "projectStorageHardCapGb"
  | "blobStorageGb"
  | "rootfsStorageGb"
  | "spotCpuHoursMonthly"
  | "spotRamGbHoursMonthly"
  | "standardCpuHoursMonthly"
  | "standardRamGbHoursMonthly";

type ExpectedUsageEstimate = Partial<Record<ExpectedUsageEstimateKey, number>>;

const EXPECTED_USAGE_ESTIMATE_KEYS: readonly ExpectedUsageEstimateKey[] = [
  "aiUnits7d",
  "egress7dGb",
  "projectStorageHardCapGb",
  "blobStorageGb",
  "rootfsStorageGb",
  "spotCpuHoursMonthly",
  "spotRamGbHoursMonthly",
  "standardCpuHoursMonthly",
  "standardRamGbHoursMonthly",
];

interface MembershipTierPricingModel {
  assumptions?: Partial<MembershipTierPricingAssumptions>;
  expected_usage?: ExpectedUsageEstimate;
}

interface NormalizedMembershipTierPricingModel {
  assumptions: MembershipTierPricingAssumptions;
  expected_usage: ExpectedUsageEstimate;
}

interface MembershipTierImportCandidate {
  key: string;
  sourceId: string;
  sourceLabel?: string;
  targetId: string;
  targetLabel?: string;
  match: "label" | "id" | "new";
  payload: AdminMembershipTierPayload;
  disabledReason?: string;
}

interface Tier {
  key?: string;
  id: string;
  label?: string;
  store_visible?: boolean;
  store_description?: string;
  store_highlights?: readonly string[];
  site_license_pool_description?: string;
  team_visible?: boolean;
  course_store_visible?: boolean;
  course_allowed_domains?: string[];
  priority?: number;
  price_monthly?: number;
  price_yearly?: number;
  trial_days?: number;
  course_price?: number;
  course_duration_days?: number;
  course_grace_days?: number;
  instructor_purchase_visible?: boolean;
  instructor_term_price?: number;
  instructor_term_days?: number;
  project_defaults?: any;
  ai_limits?: any;
  features?: any;
  usage_limits?: any;
  pricing_model?: MembershipTierPricingModel;
  disabled?: boolean;
  notes?: string;
  history?: any[];
  subscription_count?: number;
  subscribed_account_count?: number;
  team_seat_count?: number;
  team_account_count?: number;
  course_account_count?: number;
  site_account_count?: number;
  admin_assigned_count?: number;
  site_license_count?: number;
  total_account_count?: number;
  total_active_account_count?: number;
  has_usage_history?: boolean;
  created?: dayjs.Dayjs;
  updated?: dayjs.Dayjs;
}

function parseJsonField(
  value: string | unknown | undefined,
  label: string,
): any | undefined {
  if (value == null) return undefined;
  if (typeof value === "string" && value.trim() === "") return undefined;
  try {
    if (typeof value !== "string") {
      return value;
    }
    const parsed = jsonic(value);
    if (parsed != null && typeof parsed !== "object") {
      throw Error(`Expected a JSON object`);
    }
    return parsed;
  } catch (err) {
    throw Error(`Invalid JSON for ${label}: ${err}`);
  }
}

function normalizedOptionalNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function normalizedOptionalPrice(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : undefined;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const numberValue = Number(value);
    return Number.isFinite(numberValue) ? numberValue : undefined;
  }
  return undefined;
}

function yearlyPriceMonthlyDisplay(value: unknown): string {
  const yearly = normalizedOptionalPrice(value);
  return yearly == null
    ? "Effective monthly price appears here."
    : `${currency(yearly / 12)} / month billed annually`;
}

function normalizedOptionalString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

function parseStoreHighlightsText(value: unknown): string[] {
  if (typeof value !== "string") return [];
  const highlights = value
    .split(/\r?\n/)
    .map((item) => item.trim())
    .filter(Boolean);
  return highlights;
}

function storeHighlightsToText(value: unknown): string {
  return Array.isArray(value)
    ? value
        .filter((item): item is string => typeof item === "string")
        .join("\n")
    : "";
}

function bytesToGigabytes(value: unknown): number | undefined {
  const bytes = normalizedOptionalNumber(value);
  return bytes == null ? undefined : bytes / BYTES_PER_GB;
}

function gigabytesToBytes(value: unknown): number | undefined {
  const gigabytes = normalizedOptionalNumber(value);
  return gigabytes == null ? undefined : Math.round(gigabytes * BYTES_PER_GB);
}

function secondsToCpuHours(value: unknown): number | undefined {
  const seconds = normalizedOptionalNumber(value);
  return seconds == null ? undefined : seconds / SECONDS_PER_CPU_HOUR;
}

function cpuHoursToSeconds(value: unknown): number | undefined {
  const cpuHours = normalizedOptionalNumber(value);
  return cpuHours == null
    ? undefined
    : Math.round(cpuHours * SECONDS_PER_CPU_HOUR);
}

function normalizedRecord(value: unknown): Record<string, unknown> {
  return value != null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function cleanProjectDefaults(value: unknown): Record<string, unknown> {
  const projectDefaults = { ...normalizedRecord(value) };
  for (const key of REMOVED_PROJECT_DEFAULT_KEYS) {
    delete projectDefaults[key];
  }
  return projectDefaults;
}

function normalizeExpectedUsageEstimate(value: unknown): ExpectedUsageEstimate {
  const record = normalizedRecord(value);
  const estimate: ExpectedUsageEstimate = {};
  for (const key of EXPECTED_USAGE_ESTIMATE_KEYS) {
    const numberValue = normalizedOptionalNumber(record[key]);
    if (numberValue != null) {
      estimate[key] = Math.max(0, numberValue);
    }
  }
  return estimate;
}

function normalizePricingModel(
  value: unknown,
): NormalizedMembershipTierPricingModel {
  const record = normalizedRecord(value);
  return {
    assumptions: normalizeMembershipTierPricingAssumptions(
      normalizedRecord(record.assumptions),
    ),
    expected_usage: normalizeExpectedUsageEstimate(record.expected_usage),
  };
}

function formattedNumber(value: number, digits = 1): string {
  return Number.isFinite(value) ? value.toFixed(digits) : "∞";
}

function formattedPercent(value: number): string {
  return Number.isFinite(value) ? `${Math.round(value * 100)}%` : "∞";
}

function riskSeverityType(severity: MembershipTierRiskSeverity) {
  switch (severity) {
    case "danger":
      return "error";
    case "warning":
      return "warning";
    case "notice":
      return "info";
    case "ok":
      return "success";
  }
}

// Keys that have their own control in the tier form. The "Advanced JSON"
// editors show and accept only the other keys, so a value is never edited in
// two places. Before this, a value typed in the JSON was silently replaced on
// save by its control's value.
export const MODELED_TIER_JSON_KEYS = {
  project_defaults: ["memory", "memory_request", "disk_quota"],
  features: [
    "create_hosts",
    "project_network",
    "project_host_tier",
    "private_app_hostnames_per_project",
  ],
  ai_limits: ["units_5h", "units_7d"],
  usage_limits: [
    "shared_compute_priority",
    "total_storage_soft_bytes",
    "total_storage_hard_bytes",
    "max_projects",
    "max_sponsored_running_projects",
    "max_snapshots_per_project",
    "max_backups_per_project",
    "egress_5h_bytes",
    "egress_7d_bytes",
    "cpu_5h_seconds",
    "cpu_7d_seconds",
    "credit_spend_limit_5h_usd",
    "credit_spend_limit_7d_usd",
    "prepaid_host_usage_limit_5h_usd",
    "prepaid_host_usage_limit_7d_usd",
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
  ],
} as const;

type ModeledTierJsonField = keyof typeof MODELED_TIER_JSON_KEYS;

function withoutModeledKeys(
  field: ModeledTierJsonField,
  obj: Record<string, unknown> | undefined | null,
): Record<string, unknown> {
  const rest = { ...(obj ?? {}) };
  for (const key of MODELED_TIER_JSON_KEYS[field]) {
    delete rest[key];
  }
  return rest;
}

function assertNoModeledKeys(
  field: ModeledTierJsonField,
  obj: Record<string, unknown>,
) {
  const keys = MODELED_TIER_JSON_KEYS[field].filter((key) => key in obj);
  if (keys.length > 0) {
    throw Error(
      `${keys.map((key) => `${field}.${key}`).join(", ")} ${
        keys.length == 1 ? "has its own field" : "have their own fields"
      } in the tier form; set ${
        keys.length == 1 ? "it" : "them"
      } there, not in the Advanced JSON, and remove ${
        keys.length == 1 ? "it" : "them"
      } from the JSON.`,
    );
  }
}

function setOrDeleteUsageLimit(
  usage_limits: Record<string, unknown>,
  key: string,
  value: unknown,
) {
  setOrDeleteNumber(usage_limits, key, value);
}

function setOrDeleteNumber(
  obj: Record<string, unknown>,
  key: string,
  value: unknown,
) {
  if (typeof value === "number" && Number.isFinite(value)) {
    obj[key] = value;
  } else {
    delete obj[key];
  }
}

function setOrDeleteBoolean(
  obj: Record<string, unknown>,
  key: string,
  value: unknown,
) {
  if (typeof value === "boolean") {
    obj[key] = value;
  } else {
    delete obj[key];
  }
}

export function tierToFormValues(tier: Partial<Tier>) {
  const projectDefaults = cleanProjectDefaults(tier.project_defaults);
  return {
    ...tier,
    pricing_model: normalizePricingModel(tier.pricing_model),
    course_allowed_domains: normalizeMembershipTierCourseAllowedDomains(
      tier.course_allowed_domains,
    ),
    store_highlights_text: storeHighlightsToText(tier.store_highlights),
    // The JSON editors hold only keys without their own control.
    project_defaults: withoutModeledKeys("project_defaults", projectDefaults),
    ai_limits: withoutModeledKeys("ai_limits", tier.ai_limits),
    features: withoutModeledKeys("features", tier.features),
    usage_limits: withoutModeledKeys("usage_limits", tier.usage_limits),
    project_default_memory_mb: normalizedOptionalNumber(projectDefaults.memory),
    project_default_memory_request_mb: normalizedOptionalNumber(
      projectDefaults.memory_request,
    ),
    project_default_disk_quota_mb: normalizedOptionalNumber(
      projectDefaults.disk_quota,
    ),
    feature_create_hosts:
      typeof tier.features?.create_hosts === "boolean"
        ? tier.features.create_hosts
        : false,
    feature_project_host_tier: normalizedOptionalNumber(
      tier.features?.project_host_tier,
    ),
    feature_project_network:
      tier.features?.project_network === true
        ? "allow"
        : tier.features?.project_network === false
          ? "block"
          : "default",
    ai_limit_units_5h: normalizedOptionalNumber(tier.ai_limits?.units_5h),
    ai_limit_units_7d: normalizedOptionalNumber(tier.ai_limits?.units_7d),
    usage_limit_shared_compute_priority: normalizedOptionalNumber(
      tier.usage_limits?.shared_compute_priority,
    ),
    usage_limit_total_storage_soft_gb: bytesToGigabytes(
      tier.usage_limits?.total_storage_soft_bytes,
    ),
    usage_limit_total_storage_hard_gb: bytesToGigabytes(
      tier.usage_limits?.total_storage_hard_bytes,
    ),
    usage_limit_max_projects: normalizedOptionalNumber(
      tier.usage_limits?.max_projects,
    ),
    usage_limit_max_sponsored_running_projects: normalizedOptionalNumber(
      tier.usage_limits?.max_sponsored_running_projects,
    ),
    usage_limit_max_snapshots_per_project: normalizedOptionalNumber(
      tier.usage_limits?.max_snapshots_per_project,
    ),
    usage_limit_max_backups_per_project: normalizedOptionalNumber(
      tier.usage_limits?.max_backups_per_project,
    ),
    usage_limit_egress_5h_gb: bytesToGigabytes(
      tier.usage_limits?.egress_5h_bytes,
    ),
    usage_limit_egress_7d_gb: bytesToGigabytes(
      tier.usage_limits?.egress_7d_bytes,
    ),
    usage_limit_cpu_5h_hours: secondsToCpuHours(
      tier.usage_limits?.cpu_5h_seconds,
    ),
    usage_limit_cpu_7d_hours: secondsToCpuHours(
      tier.usage_limits?.cpu_7d_seconds,
    ),
    usage_limit_credit_spend_limit_5h_usd: normalizedOptionalNumber(
      tier.usage_limits?.credit_spend_limit_5h_usd,
    ),
    usage_limit_credit_spend_limit_7d_usd: normalizedOptionalNumber(
      tier.usage_limits?.credit_spend_limit_7d_usd,
    ),
    usage_limit_prepaid_host_usage_limit_5h_usd: normalizedOptionalNumber(
      tier.usage_limits?.prepaid_host_usage_limit_5h_usd,
    ),
    usage_limit_prepaid_host_usage_limit_7d_usd: normalizedOptionalNumber(
      tier.usage_limits?.prepaid_host_usage_limit_7d_usd,
    ),
    usage_limit_acp_max_queued_per_account: normalizedOptionalNumber(
      tier.usage_limits?.acp_max_queued_per_account,
    ),
    usage_limit_acp_max_queued_per_thread: normalizedOptionalNumber(
      tier.usage_limits?.acp_max_queued_per_thread,
    ),
    usage_limit_acp_max_running_per_account: normalizedOptionalNumber(
      tier.usage_limits?.acp_max_running_per_account,
    ),
    usage_limit_acp_max_running_per_project: normalizedOptionalNumber(
      tier.usage_limits?.acp_max_running_per_project,
    ),
    usage_limit_acp_max_active_automations_per_project:
      normalizedOptionalNumber(
        tier.usage_limits?.acp_max_active_automations_per_project,
      ),
    usage_limit_sensor_min_interval_minutes: normalizedOptionalNumber(
      tier.usage_limits?.sensor_min_interval_minutes,
    ),
    usage_limit_sensor_max_wakes_per_day: normalizedOptionalNumber(
      tier.usage_limits?.sensor_max_wakes_per_day,
    ),
    usage_limit_sensor_max_active_watchers: normalizedOptionalNumber(
      tier.usage_limits?.sensor_max_active_watchers,
    ),
    usage_limit_sensor_max_active_watchers_per_agent: normalizedOptionalNumber(
      tier.usage_limits?.sensor_max_active_watchers_per_agent,
    ),
    usage_limit_agent_memory_max_notes: normalizedOptionalNumber(
      tier.usage_limits?.agent_memory_max_notes,
    ),
    usage_limit_agent_memory_max_mb: normalizedOptionalNumber(
      tier.usage_limits?.agent_memory_max_mb,
    ),
    usage_limit_cloud_home_max_volumes: normalizedOptionalNumber(
      tier.usage_limits?.cloud_home_max_volumes,
    ),
    usage_limit_cloud_home_max_gb: normalizedOptionalNumber(
      tier.usage_limits?.cloud_home_max_gb,
    ),
    active: !tier.disabled,
  };
}

export function buildMembershipTierPayload(values): AdminMembershipTierPayload {
  const project_defaults = cleanProjectDefaults(
    parseJsonField(values.project_defaults, "project_defaults"),
  );
  const ai_limits = (parseJsonField(values.ai_limits, "ai_limits") ??
    {}) as Record<string, unknown>;
  const features = (parseJsonField(values.features, "features") ??
    {}) as Record<string, unknown>;
  const usage_limits = (parseJsonField(values.usage_limits, "usage_limits") ??
    {}) as Record<string, unknown>;
  // A modeled key in the JSON would be overwritten by its field below: refuse
  // it rather than silently drop the edit.
  assertNoModeledKeys("project_defaults", project_defaults);
  assertNoModeledKeys("ai_limits", ai_limits);
  assertNoModeledKeys("features", features);
  assertNoModeledKeys("usage_limits", usage_limits);
  setOrDeleteNumber(
    project_defaults,
    "memory",
    values.project_default_memory_mb,
  );
  setOrDeleteNumber(
    project_defaults,
    "memory_request",
    values.project_default_memory_request_mb,
  );
  setOrDeleteNumber(
    project_defaults,
    "disk_quota",
    values.project_default_disk_quota_mb,
  );
  setOrDeleteBoolean(features, "create_hosts", values.feature_create_hosts);
  setOrDeleteBoolean(
    features,
    "project_network",
    values.feature_project_network === "allow"
      ? true
      : values.feature_project_network === "block"
        ? false
        : undefined,
  );
  setOrDeleteNumber(
    features,
    "project_host_tier",
    values.feature_project_host_tier,
  );
  setOrDeleteNumber(ai_limits, "units_5h", values.ai_limit_units_5h);
  setOrDeleteNumber(ai_limits, "units_7d", values.ai_limit_units_7d);
  setOrDeleteUsageLimit(
    usage_limits,
    "shared_compute_priority",
    values.usage_limit_shared_compute_priority,
  );
  setOrDeleteUsageLimit(
    usage_limits,
    "total_storage_soft_bytes",
    gigabytesToBytes(values.usage_limit_total_storage_soft_gb),
  );
  setOrDeleteUsageLimit(
    usage_limits,
    "total_storage_hard_bytes",
    gigabytesToBytes(values.usage_limit_total_storage_hard_gb),
  );
  setOrDeleteUsageLimit(
    usage_limits,
    "max_projects",
    values.usage_limit_max_projects,
  );
  setOrDeleteUsageLimit(
    usage_limits,
    "max_sponsored_running_projects",
    values.usage_limit_max_sponsored_running_projects,
  );
  setOrDeleteUsageLimit(
    usage_limits,
    "max_snapshots_per_project",
    values.usage_limit_max_snapshots_per_project,
  );
  setOrDeleteUsageLimit(
    usage_limits,
    "max_backups_per_project",
    values.usage_limit_max_backups_per_project,
  );
  setOrDeleteUsageLimit(
    usage_limits,
    "egress_5h_bytes",
    gigabytesToBytes(values.usage_limit_egress_5h_gb),
  );
  setOrDeleteUsageLimit(
    usage_limits,
    "egress_7d_bytes",
    gigabytesToBytes(values.usage_limit_egress_7d_gb),
  );
  setOrDeleteUsageLimit(
    usage_limits,
    "cpu_5h_seconds",
    cpuHoursToSeconds(values.usage_limit_cpu_5h_hours),
  );
  setOrDeleteUsageLimit(
    usage_limits,
    "cpu_7d_seconds",
    cpuHoursToSeconds(values.usage_limit_cpu_7d_hours),
  );
  setOrDeleteUsageLimit(
    usage_limits,
    "credit_spend_limit_5h_usd",
    values.usage_limit_credit_spend_limit_5h_usd,
  );
  setOrDeleteUsageLimit(
    usage_limits,
    "credit_spend_limit_7d_usd",
    values.usage_limit_credit_spend_limit_7d_usd,
  );
  setOrDeleteUsageLimit(
    usage_limits,
    "prepaid_host_usage_limit_5h_usd",
    values.usage_limit_prepaid_host_usage_limit_5h_usd,
  );
  setOrDeleteUsageLimit(
    usage_limits,
    "prepaid_host_usage_limit_7d_usd",
    values.usage_limit_prepaid_host_usage_limit_7d_usd,
  );
  setOrDeleteUsageLimit(
    usage_limits,
    "acp_max_queued_per_account",
    values.usage_limit_acp_max_queued_per_account,
  );
  setOrDeleteUsageLimit(
    usage_limits,
    "acp_max_queued_per_thread",
    values.usage_limit_acp_max_queued_per_thread,
  );
  setOrDeleteUsageLimit(
    usage_limits,
    "acp_max_running_per_account",
    values.usage_limit_acp_max_running_per_account,
  );
  setOrDeleteUsageLimit(
    usage_limits,
    "acp_max_running_per_project",
    values.usage_limit_acp_max_running_per_project,
  );
  setOrDeleteUsageLimit(
    usage_limits,
    "acp_max_active_automations_per_project",
    values.usage_limit_acp_max_active_automations_per_project,
  );
  setOrDeleteUsageLimit(
    usage_limits,
    "sensor_min_interval_minutes",
    values.usage_limit_sensor_min_interval_minutes,
  );
  setOrDeleteUsageLimit(
    usage_limits,
    "sensor_max_wakes_per_day",
    values.usage_limit_sensor_max_wakes_per_day,
  );
  setOrDeleteUsageLimit(
    usage_limits,
    "sensor_max_active_watchers",
    values.usage_limit_sensor_max_active_watchers,
  );
  setOrDeleteUsageLimit(
    usage_limits,
    "sensor_max_active_watchers_per_agent",
    values.usage_limit_sensor_max_active_watchers_per_agent,
  );
  setOrDeleteUsageLimit(
    usage_limits,
    "agent_memory_max_notes",
    values.usage_limit_agent_memory_max_notes,
  );
  setOrDeleteUsageLimit(
    usage_limits,
    "agent_memory_max_mb",
    values.usage_limit_agent_memory_max_mb,
  );
  setOrDeleteUsageLimit(
    usage_limits,
    "cloud_home_max_volumes",
    values.usage_limit_cloud_home_max_volumes,
  );
  setOrDeleteUsageLimit(
    usage_limits,
    "cloud_home_max_gb",
    values.usage_limit_cloud_home_max_gb,
  );

  return pick(
    {
      ...values,
      project_defaults,
      ai_limits,
      features,
      usage_limits,
      pricing_model: normalizePricingModel(values.pricing_model),
      store_description: normalizedOptionalString(values.store_description),
      store_highlights: parseStoreHighlightsText(values.store_highlights_text),
      site_license_pool_description: normalizedOptionalString(
        values.site_license_pool_description,
      ),
      team_visible: values.team_visible,
      course_allowed_domains: normalizeMembershipTierCourseAllowedDomains(
        values.course_allowed_domains,
      ),
      disabled: !values.active,
    },
    [
      "id",
      "label",
      "store_visible",
      "store_description",
      "store_highlights",
      "site_license_pool_description",
      "team_visible",
      "course_store_visible",
      "course_allowed_domains",
      "priority",
      "price_monthly",
      "price_yearly",
      "trial_days",
      "course_price",
      "course_duration_days",
      "course_grace_days",
      "instructor_purchase_visible",
      "instructor_term_price",
      "instructor_term_days",
      "project_defaults",
      "ai_limits",
      "features",
      "usage_limits",
      "pricing_model",
      "disabled",
      "notes",
    ],
  ) as AdminMembershipTierPayload;
}

function membershipTierExportPayload(tiers: Tier[]) {
  return {
    type: MEMBERSHIP_TIER_EXPORT_TYPE,
    version: MEMBERSHIP_TIER_EXPORT_VERSION,
    exported_at: new Date().toISOString(),
    membership_tiers: sortBy(
      tiers.map((tier) => buildMembershipTierPayload(tierToFormValues(tier))),
      "id",
    ),
  };
}

function parseMembershipTierImportJson(
  value: unknown,
): AdminMembershipTierPayload[] {
  const record = normalizedRecord(value);
  const rawTiers = Array.isArray(value)
    ? value
    : Array.isArray(record.membership_tiers)
      ? record.membership_tiers
      : Array.isArray(record.tiers)
        ? record.tiers
        : undefined;
  if (rawTiers == null) {
    throw Error(
      "Expected a JSON object with membership_tiers, or a plain array of tiers.",
    );
  }
  return rawTiers.map((tier, index) => {
    if (tier == null || typeof tier !== "object" || Array.isArray(tier)) {
      throw Error(`Tier ${index + 1} is not an object.`);
    }
    const payload = buildMembershipTierPayload(tierToFormValues(tier as Tier));
    if (!payload.id?.trim()) {
      throw Error(`Tier ${index + 1} is missing an id.`);
    }
    return payload;
  });
}

function prioritySortValue(tier: Tier): number {
  const priority = Number(tier.priority);
  return Number.isFinite(priority) ? priority : Number.NEGATIVE_INFINITY;
}

function suggestedDuplicateTierId(
  sourceId: string,
  tiers: Record<string, Tier>,
) {
  const base = `${sourceId || "tier"}-copy`;
  if (tiers[base] == null) return base;
  for (let i = 2; i < 1000; i++) {
    const candidate = `${base}-${i}`;
    if (tiers[candidate] == null) return candidate;
  }
  return `${base}-${Date.now()}`;
}

function useMembershipTiers() {
  const [data, set_data] = React.useState<{ [key: string]: Tier }>({});
  const [total_active_account_count, set_total_active_account_count] =
    React.useState<number | null>(null);
  const [overview, set_overview] =
    React.useState<MembershipTierAdminOverview | null>(null);
  const [editing, set_editing] = React.useState<Tier | null>(null);
  const [saving, set_saving] = React.useState<boolean>(false);
  const [loading, set_loading] = React.useState<boolean>(false);
  const [last_saved, set_last_saved] = React.useState<Tier | null>(null);
  const [error, set_error] = React.useState<string>("");
  const { runFreshAuthAction, freshAuthModalProps } = useFreshAuthAction();

  const [form] = Form.useForm();

  async function runFreshTierMutation(
    action: () => Promise<void>,
  ): Promise<boolean> {
    set_saving(true);
    try {
      return await runFreshAuthAction(async () => {
        await action();
        await load();
        set_error("");
      });
    } finally {
      set_saving(false);
    }
  }

  async function load() {
    set_loading(true);
    try {
      const result =
        await webapp_client.conat_client.hub.purchases.getMembershipTierAdminOverview(
          {},
        );
      const next = {};
      for (const row of result.tiers ?? []) {
        const tier = applyMembershipTierTemplateFallbacks({
          ...row,
        } as Partial<Tier> & { id: string }) as Tier;
        if (tier.created) tier.created = dayjs(tier.created);
        if (tier.updated) tier.updated = dayjs(tier.updated);
        next[tier.id] = tier;
      }
      set_error("");
      set_data(next);
      set_total_active_account_count(result.total_active_account_count ?? null);
      set_overview(result);
    } catch (err) {
      set_error(err.message ?? String(err));
    } finally {
      set_loading(false);
    }
  }

  React.useEffect(() => {
    load();
  }, []);

  React.useEffect(() => {
    if (editing != null) {
      form.resetFields();
      form.setFieldsValue(tierToFormValues(editing));
    }
    if (last_saved != null) {
      set_last_saved(null);
    }
  }, [editing, form]);

  async function save(values): Promise<boolean> {
    const formValues = form.getFieldsValue(true);
    const mergedValues = {
      ...(editing != null ? tierToFormValues(editing) : {}),
      ...formValues,
      ...values,
      id: values.id ?? formValues.id ?? editing?.id,
    };
    const val_orig: Tier = { ...mergedValues };

    try {
      const payload = buildMembershipTierPayload(mergedValues);
      const completed = await runFreshTierMutation(async () => {
        await webapp_client.conat_client.hub.purchases.updateMembershipTier({
          browser_id: webapp_client.browser_id,
          tier: payload,
        });
      });
      if (completed) {
        set_last_saved(val_orig);
        set_editing(null);
      }
      return completed;
    } catch (err) {
      set_error(err.message ?? String(err));
      // Keep the form as the admin left it. Re-deriving it from these form
      // values would reset each field from the JSON objects and lose edits.
      if (editing == null) {
        set_editing(val_orig);
      }
      return false;
    }
  }

  async function create_tier_from_template({
    id,
    label,
    template,
  }: {
    id: string;
    label: string;
    template: TemplateKey;
  }): Promise<boolean> {
    const trimmedId = id.trim();
    const trimmedLabel = label.trim();
    if (data[trimmedId] != null) {
      throw Error(`membership tier "${trimmedId}" already exists`);
    }
    const templateTier = TIER_TEMPLATES[template];
    const tier = applyMembershipTierTemplateFallbacks({
      ...templateTier,
      store_description: templateTier.store_description ?? undefined,
      site_license_pool_description:
        templateTier.site_license_pool_description ?? undefined,
      notes: templateTier.notes ?? undefined,
      id: trimmedId,
      label: trimmedLabel,
      store_visible: false,
      team_visible: false,
      course_store_visible: false,
      course_allowed_domains: [],
      disabled: false,
    } as Partial<Tier> & { id: string });
    const values = tierToFormValues(tier);
    const payload = buildMembershipTierPayload(values);
    try {
      const completed = await runFreshTierMutation(async () => {
        await webapp_client.conat_client.hub.purchases.createMembershipTier({
          browser_id: webapp_client.browser_id,
          tier: payload,
        });
      });
      if (completed) {
        set_editing(
          applyMembershipTierTemplateFallbacks(
            payload as Partial<Tier> & { id: string },
          ) as Tier,
        );
      }
      return completed;
    } catch (err) {
      set_error(err.message ?? String(err));
      throw err;
    }
  }

  async function duplicate_tier({
    id,
    source,
  }: {
    id: string;
    source: Tier;
  }): Promise<Tier | null> {
    const trimmedId = id.trim();
    if (data[trimmedId] != null) {
      throw Error(`membership tier "${trimmedId}" already exists`);
    }
    const payload = buildMembershipTierPayload({
      ...tierToFormValues(source),
      id: trimmedId,
      active: false,
      store_visible: false,
      team_visible: false,
      course_store_visible: false,
    });
    try {
      const completed = await runFreshTierMutation(async () => {
        await webapp_client.conat_client.hub.purchases.createMembershipTier({
          browser_id: webapp_client.browser_id,
          tier: payload,
        });
      });
      if (!completed) return null;
      return applyMembershipTierTemplateFallbacks(
        payload as Partial<Tier> & { id: string },
      ) as Tier;
    } catch (err) {
      set_error(err.message ?? String(err));
      throw err;
    }
  }

  async function import_tiers(
    payloads: AdminMembershipTierPayload[],
  ): Promise<boolean> {
    try {
      return await runFreshTierMutation(async () => {
        await webapp_client.conat_client.hub.purchases.importMembershipTiers({
          browser_id: webapp_client.browser_id,
          tiers: payloads,
        });
      });
    } catch (err) {
      set_error(err.message ?? String(err));
      throw err;
    }
  }

  async function delete_tier(id: string | undefined) {
    if (!id) return;
    try {
      if (data[id]?.has_usage_history !== false) {
        throw Error("cannot delete a tier with usage history");
      }
      await runFreshTierMutation(async () => {
        await webapp_client.conat_client.hub.purchases.deleteMembershipTier({
          browser_id: webapp_client.browser_id,
          id,
        });
      });
    } catch (err) {
      set_error(err.message ?? String(err));
    }
  }

  return {
    data,
    total_active_account_count,
    overview,
    form,
    editing,
    saving,
    delete_tier,
    loading,
    last_saved,
    error,
    set_error,
    set_editing,
    freshAuthModalProps,
    create_tier_from_template,
    duplicate_tier,
    import_tiers,
    save,
    load,
  };
}

export function MembershipTiers() {
  const intl = useIntl();
  const projectLabel = intl.formatMessage(labels.project);
  const workspaceDefaultsLabel = intl.formatMessage(
    {
      id: "admin.membership-tiers.project-defaults",
      defaultMessage: "{projectLabel} Defaults",
    },
    { projectLabel },
  );
  const {
    data,
    total_active_account_count,
    overview,
    form,
    editing,
    saving,
    delete_tier,
    loading,
    last_saved,
    error,
    set_error,
    set_editing,
    freshAuthModalProps,
    create_tier_from_template,
    duplicate_tier,
    import_tiers,
    save,
    load,
  } = useMembershipTiers();
  const [createTierForm] = Form.useForm();
  const [duplicateTierForm] = Form.useForm();
  const [createTierOpen, setCreateTierOpen] = React.useState(false);
  const [duplicateTierOpen, setDuplicateTierOpen] = React.useState(false);
  const importFileInputRef = React.useRef<HTMLInputElement | null>(null);
  const [importModalOpen, setImportModalOpen] = React.useState(false);
  const [importCandidates, setImportCandidates] = React.useState<
    MembershipTierImportCandidate[]
  >([]);
  const [importSelectedKeys, setImportSelectedKeys] = React.useState<
    React.Key[]
  >([]);
  const [importError, setImportError] = React.useState("");
  const [importing, setImporting] = React.useState(false);
  const [jsonErrors, setJsonErrors] = React.useState<Record<string, string>>(
    {},
  );
  const [pricingAssumptions, setPricingAssumptions] =
    React.useState<MembershipTierPricingAssumptions>(
      () => DEFAULT_MEMBERSHIP_TIER_PRICING_ASSUMPTIONS,
    );
  const [expectedUsageEstimate, setExpectedUsageEstimate] =
    React.useState<ExpectedUsageEstimate>({});

  React.useEffect(() => {
    const pricingModel = normalizePricingModel(editing?.pricing_model);
    setPricingAssumptions(pricingModel.assumptions);
    setExpectedUsageEstimate(pricingModel.expected_usage);
    form.setFieldsValue({ pricing_model: pricingModel });
  }, [editing, form]);

  function updatePricingModelFormValue(
    assumptions: MembershipTierPricingAssumptions,
    expected_usage: ExpectedUsageEstimate,
  ) {
    form.setFieldsValue({
      pricing_model: {
        assumptions,
        expected_usage,
      },
    });
  }

  function updatePricingAssumption(
    key: keyof MembershipTierPricingAssumptions,
    value: number | null,
  ) {
    setPricingAssumptions((prev) => {
      const next = normalizeMembershipTierPricingAssumptions({
        ...prev,
        [key]: typeof value === "number" && Number.isFinite(value) ? value : 0,
      });
      updatePricingModelFormValue(next, expectedUsageEstimate);
      return next;
    });
  }

  function resetPricingAssumptions() {
    setPricingAssumptions(DEFAULT_MEMBERSHIP_TIER_PRICING_ASSUMPTIONS);
    updatePricingModelFormValue(
      DEFAULT_MEMBERSHIP_TIER_PRICING_ASSUMPTIONS,
      expectedUsageEstimate,
    );
  }

  function updateExpectedUsageEstimate(
    key: ExpectedUsageEstimateKey,
    value: number | null,
  ) {
    setExpectedUsageEstimate((prev) => {
      const estimate = { ...prev };
      if (typeof value === "number" && Number.isFinite(value)) {
        estimate[key] = Math.max(0, value);
      } else {
        delete estimate[key];
      }
      updatePricingModelFormValue(pricingAssumptions, estimate);
      return estimate;
    });
  }

  function resetExpectedUsageEstimate() {
    setExpectedUsageEstimate({});
    updatePricingModelFormValue(pricingAssumptions, {});
  }

  function render_edit() {
    const onFinish = (values) => save(values);
    const editingExisting = editing?.id != null && data[editing.id] != null;
    const updateJsonError = (field: string, err?: string) => {
      setJsonErrors((prev) => {
        const next = { ...prev };
        if (err) {
          next[field] = err;
        } else {
          delete next[field];
        }
        return next;
      });
    };
    const hasJsonErrors = Object.keys(jsonErrors).length > 0;
    const fieldCol = { xs: 24, md: 12, xl: 8 };
    const wideFieldCol = { xs: 24, lg: 12 };
    const cardStyle = {
      marginBottom: "16px",
      borderRadius: "14px",
      boxShadow: "0 8px 24px rgba(15, 23, 42, 0.08)",
      border: `1px solid ${UI_COLORS.border}`,
    };
    const cardBodyStyle: React.CSSProperties = {
      background:
        "var(--membership-panel, linear-gradient(135deg, rgba(255,255,255,0.98), rgba(248,250,252,0.86)))",
      borderRadius: "0 0 14px 14px",
    };
    const collapseStyle: React.CSSProperties = {
      ...cardStyle,
      overflow: "hidden",
      background:
        "var(--membership-panel, linear-gradient(135deg, rgba(255,255,255,0.98), rgba(248,250,252,0.9)))",
    };
    const sectionIntroStyle = {
      color: UI_COLORS.secondary,
      marginTop: "-4px",
      marginBottom: "16px",
    };
    const compactInputStyle = { width: "100%" };
    const valueText = (value: unknown, suffix = "") => {
      if (value == null || value === "") return null;
      return `${value}${suffix}`;
    };
    const summaryPieces = (...pieces: Array<string | null | undefined>) =>
      pieces.filter(Boolean).join(" · ");
    const cardSummary = (
      render: (getFieldValue: (name: string) => unknown) => string,
    ) => (
      <Form.Item noStyle shouldUpdate>
        {({ getFieldValue }) => (
          <Text type="secondary" style={{ fontSize: "13px" }}>
            {render(getFieldValue)}
          </Text>
        )}
      </Form.Item>
    );
    const editorCard = ({
      title,
      subtitle,
      summary,
      defaultCollapsed = true,
      children,
    }: {
      title: string;
      subtitle: string;
      summary: React.ReactNode;
      defaultCollapsed?: boolean;
      children: React.ReactNode;
    }) => (
      <Collapse
        defaultActiveKey={defaultCollapsed ? [] : [title]}
        style={collapseStyle}
      >
        <CollapsePanel
          key={title}
          header={
            <div style={{ width: "100%" }}>
              <Space wrap style={{ width: "100%" }}>
                <Text strong>{title}</Text>
                {summary}
              </Space>
              <div
                style={{
                  color: UI_COLORS.secondary,
                  fontSize: "12px",
                  fontWeight: 400,
                  marginTop: "2px",
                  whiteSpace: "normal",
                }}
              >
                {subtitle}
              </div>
            </div>
          }
        >
          <div style={cardBodyStyle}>{children}</div>
        </CollapsePanel>
      </Collapse>
    );
    const fieldGroup = ({
      title,
      children,
      note,
    }: {
      title: string;
      children: React.ReactNode;
      note?: string;
    }) => (
      <div
        style={{
          border: `1px solid ${UI_COLORS.border}`,
          borderRadius: "10px",
          padding: "14px",
          background: "var(--membership-panel, rgba(255,255,255,0.7))",
          marginBottom: "14px",
        }}
      >
        <div style={{ marginBottom: note ? "4px" : "12px" }}>
          <Text strong>{title}</Text>
        </div>
        {note && (
          <div style={{ color: UI_COLORS.secondary, marginBottom: "12px" }}>
            {note}
          </div>
        )}
        {children}
      </div>
    );
    const fieldHelp = (text: string) => (
      <span style={{ color: UI_COLORS.secondary }}>{text}</span>
    );
    const pricingInputFromForm = (
      getFieldValue: (name: string) => unknown,
    ): MembershipTierPricingInput => {
      const usageLimits = normalizedRecord(getFieldValue("usage_limits"));
      const projectDefaults = normalizedRecord(
        getFieldValue("project_defaults"),
      );
      return {
        priceMonthlyUsd: normalizedOptionalPrice(
          getFieldValue("price_monthly"),
        ),
        priceYearlyUsd: normalizedOptionalPrice(getFieldValue("price_yearly")),
        aiUnits7d:
          normalizedOptionalNumber(getFieldValue("ai_limit_units_7d")) ??
          normalizedOptionalNumber(
            normalizedRecord(getFieldValue("ai_limits")).units_7d,
          ),
        egress7dGb:
          normalizedOptionalNumber(getFieldValue("usage_limit_egress_7d_gb")) ??
          bytesToGigabytes(usageLimits.egress_7d_bytes),
        projectStorageHardCapGb:
          normalizedOptionalNumber(
            getFieldValue("usage_limit_total_storage_hard_gb"),
          ) ?? bytesToGigabytes(usageLimits.total_storage_hard_bytes),
        blobStorageGb:
          bytesToGigabytes(usageLimits.blob_account_total_bytes) ??
          normalizedOptionalNumber(usageLimits.blob_account_total_gb),
        rootfsStorageGb:
          normalizedOptionalNumber(usageLimits.rootfs_total_storage_gb) ??
          bytesToGigabytes(usageLimits.rootfs_total_storage_bytes),
        creditSpendLimit7dUsd:
          normalizedOptionalNumber(
            getFieldValue("usage_limit_credit_spend_limit_7d_usd"),
          ) ?? normalizedOptionalNumber(usageLimits.credit_spend_limit_7d_usd),
        prepaidHostUsageLimit7dUsd:
          normalizedOptionalNumber(
            getFieldValue("usage_limit_prepaid_host_usage_limit_7d_usd"),
          ) ??
          normalizedOptionalNumber(usageLimits.prepaid_host_usage_limit_7d_usd),
        cpu7dHours:
          normalizedOptionalNumber(getFieldValue("usage_limit_cpu_7d_hours")) ??
          secondsToCpuHours(usageLimits.cpu_7d_seconds),
        projectMemoryMb:
          normalizedOptionalNumber(
            getFieldValue("project_default_memory_mb"),
          ) ?? normalizedOptionalNumber(projectDefaults.memory),
        maxSponsoredRunningProjects:
          normalizedOptionalNumber(
            getFieldValue("usage_limit_max_sponsored_running_projects"),
          ) ??
          normalizedOptionalNumber(usageLimits.max_sponsored_running_projects),
      };
    };
    const expectedPricingInput = (
      maxInput: MembershipTierPricingInput,
      estimate: ExpectedUsageEstimate,
    ): MembershipTierPricingInput => {
      const bounded = (key: ExpectedUsageEstimateKey): number | undefined => {
        const value = normalizedOptionalNumber(estimate[key]);
        if (value == null) return undefined;
        const max = normalizedOptionalNumber(maxInput[key]);
        return max == null ? value : Math.min(value, max);
      };
      return {
        priceMonthlyUsd: maxInput.priceMonthlyUsd,
        priceYearlyUsd: maxInput.priceYearlyUsd,
        aiUnits7d: bounded("aiUnits7d"),
        egress7dGb: bounded("egress7dGb"),
        projectStorageHardCapGb: bounded("projectStorageHardCapGb"),
        blobStorageGb: bounded("blobStorageGb"),
        rootfsStorageGb: bounded("rootfsStorageGb"),
        spotCpuHoursMonthly: normalizedOptionalNumber(
          estimate.spotCpuHoursMonthly,
        ),
        spotRamGbHoursMonthly: normalizedOptionalNumber(
          estimate.spotRamGbHoursMonthly,
        ),
        standardCpuHoursMonthly: normalizedOptionalNumber(
          estimate.standardCpuHoursMonthly,
        ),
        standardRamGbHoursMonthly: normalizedOptionalNumber(
          estimate.standardRamGbHoursMonthly,
        ),
      };
    };
    const monthlyFromWeeklyLabel = (value: unknown, suffix = "") => {
      const numberValue = normalizedOptionalNumber(value);
      if (numberValue == null) return "Not configured";
      const monthlyValue =
        numberValue *
        (MEMBERSHIP_TIER_PRICING_DAYS_PER_MONTH /
          MEMBERSHIP_TIER_PRICING_DAYS_PER_WEEK);
      return `${formattedNumber(monthlyValue, monthlyValue >= 100 ? 0 : 1)}${suffix ? ` ${suffix}` : ""}`;
    };
    const monthlyStorageLabel = (value: unknown, suffix = "GB") => {
      const numberValue = normalizedOptionalNumber(value);
      if (numberValue == null) return "Not configured";
      return `${formattedNumber(numberValue, numberValue >= 100 ? 0 : 1)} ${suffix}`;
    };
    const monthlyUsageLabel = (value: unknown, suffix: string, digits = 1) => {
      const numberValue = normalizedOptionalNumber(value);
      if (numberValue == null) return "Not estimated";
      return `${formattedNumber(numberValue, digits)} ${suffix}`;
    };
    const maxLabel = (value: unknown, suffix = "") => {
      const numberValue = normalizedOptionalNumber(value);
      return numberValue == null
        ? "No configured maximum."
        : `Max ${formattedNumber(numberValue, 2)}${suffix ? ` ${suffix}` : ""}`;
    };
    const riskMetric = (
      label: string,
      value: React.ReactNode,
      note?: string,
    ) => (
      <div
        style={{
          border: `1px solid ${UI_COLORS.border}`,
          borderRadius: "10px",
          padding: "12px",
          background: "var(--membership-panel, rgba(255,255,255,0.74))",
          minHeight: "76px",
        }}
      >
        <div style={{ color: UI_COLORS.secondary, fontSize: "12px" }}>
          {label}
        </div>
        <div style={{ fontSize: "18px", fontWeight: 600 }}>{value}</div>
        {note && (
          <div style={{ color: UI_COLORS.secondary, fontSize: "12px" }}>
            {note}
          </div>
        )}
      </div>
    );
    const costTableCellStyle: React.CSSProperties = {
      borderTop: `1px solid ${UI_COLORS.border}`,
      padding: "10px 12px",
      verticalAlign: "top",
    };
    const costTableNumberCellStyle: React.CSSProperties = {
      ...costTableCellStyle,
      textAlign: "right",
      fontVariantNumeric: "tabular-nums",
      whiteSpace: "nowrap",
    };
    const costTableHeaderStyle: React.CSSProperties = {
      padding: "9px 12px",
      color: UI_COLORS.secondary,
      fontSize: "12px",
      fontWeight: 600,
      textAlign: "left",
      borderBottom: `1px solid ${UI_COLORS.border}`,
      background: UI_COLORS.inset,
    };
    const expectedUsageInput = (
      key: ExpectedUsageEstimateKey,
      label: string,
      maxValue: unknown,
      opts: {
        step?: number;
        addonAfter?: string;
        extra?: string;
        unbounded?: boolean;
      } = {},
    ) => {
      const max = opts.unbounded
        ? undefined
        : normalizedOptionalNumber(maxValue);
      const rawValue = expectedUsageEstimate[key];
      const value =
        max != null && rawValue != null ? Math.min(rawValue, max) : rawValue;
      return (
        <Form.Item
          label={label}
          extra={fieldHelp(opts.extra ?? maxLabel(max, opts.addonAfter ?? ""))}
        >
          <InputNumber
            min={0}
            max={max}
            step={opts.step ?? 0.1}
            addonAfter={
              opts.addonAfter ? (
                <span style={{ whiteSpace: "nowrap" }}>{opts.addonAfter}</span>
              ) : undefined
            }
            style={compactInputStyle}
            value={value}
            onChange={(value) =>
              updateExpectedUsageEstimate(
                key,
                typeof value === "number" ? value : null,
              )
            }
          />
        </Form.Item>
      );
    };
    const assumptionInput = (
      key: keyof MembershipTierPricingAssumptions,
      label: string,
      opts: {
        step?: number;
        addonAfter?: string;
        multiplier?: number;
        extra?: string;
      } = {},
    ) => (
      <Form.Item
        label={label}
        extra={opts.extra ? fieldHelp(opts.extra) : null}
      >
        <InputNumber
          min={0}
          step={opts.step ?? 0.01}
          addonAfter={
            opts.addonAfter ? (
              <span style={{ whiteSpace: "nowrap" }}>{opts.addonAfter}</span>
            ) : undefined
          }
          style={compactInputStyle}
          value={pricingAssumptions[key] * (opts.multiplier ?? 1)}
          onChange={(value) =>
            updatePricingAssumption(
              key,
              typeof value === "number" ? value / (opts.multiplier ?? 1) : null,
            )
          }
        />
      </Form.Item>
    );

    return (
      <>
        <div style={{ margin: "16px 0 4px" }}>
          <Text type="secondary">Editing membership tier</Text>
          <Typography.Title level={3} style={{ margin: "2px 0 0" }}>
            {editing?.id} · {editing?.label?.trim() || "No display name"}
          </Typography.Title>
        </div>
        <Form
          layout="vertical"
          style={{ margin: "20px 0" }}
          size={"middle"}
          form={form}
          name="edit-membership-tier"
          onFinish={onFinish}
        >
          {editorCard({
            title: "Product",
            subtitle:
              "Public identity, pricing, purchase visibility, and internal lifecycle state.",
            summary: cardSummary((get) =>
              summaryPieces(
                `monthly ${currency(Number(get("price_monthly") ?? 0))}`,
                `yearly ${currency(Number(get("price_yearly") ?? 0))}`,
                get("store_visible") ? "public purchase" : "hidden",
                get("active") ? "enabled" : "disabled",
              ),
            ),
            children: (
              <>
                <Paragraph style={sectionIntroStyle}>
                  This card defines what users see and how the tier behaves as a
                  purchasable product.
                </Paragraph>
                <Row gutter={16}>
                  <Col span={24}>
                    <div
                      style={{
                        display: "flex",
                        flexWrap: "wrap",
                        gap: "12px 16px",
                        alignItems: "center",
                        marginBottom: "16px",
                      }}
                    >
                      <Text
                        type="secondary"
                        style={{ flex: "1 1 520px", maxWidth: "760px" }}
                      >
                        Enabled tiers can be selected for new purchases,
                        assignments, team licenses, course memberships, and
                        site-license pools. Disable a tier to retire it from new
                        use without removing existing memberships.
                      </Text>
                      <Form.Item name="active" valuePropName="checked" noStyle>
                        <Switch
                          checkedChildren="Enabled"
                          unCheckedChildren="Disabled"
                        />
                      </Form.Item>
                    </div>
                  </Col>
                </Row>
                <Row gutter={16}>
                  <Col {...fieldCol}>
                    <Form.Item
                      name="id"
                      label="Tier ID"
                      rules={[{ required: true }]}
                    >
                      <Input disabled={editingExisting} />
                    </Form.Item>
                  </Col>
                  <Col {...fieldCol}>
                    <Form.Item
                      name="label"
                      label="Display name"
                      rules={[{ required: true }]}
                    >
                      <Input />
                    </Form.Item>
                  </Col>
                  <Col {...fieldCol}>
                    <Form.Item name="priority" label="Priority">
                      <InputNumber
                        step={1}
                        precision={0}
                        style={compactInputStyle}
                      />
                    </Form.Item>
                  </Col>
                  <Col {...fieldCol}>
                    <Form.Item name="price_monthly" label="Monthly price">
                      <InputNumber
                        min={0}
                        step={1}
                        prefix="$"
                        style={compactInputStyle}
                      />
                    </Form.Item>
                  </Col>
                  <Col {...fieldCol}>
                    <Form.Item label="Yearly price">
                      <Space vertical style={{ width: "100%" }}>
                        <Form.Item name="price_yearly" noStyle>
                          <InputNumber
                            min={0}
                            step={1}
                            prefix="$"
                            style={compactInputStyle}
                          />
                        </Form.Item>
                        <Form.Item
                          noStyle
                          shouldUpdate={(prev, next) =>
                            prev.price_yearly !== next.price_yearly
                          }
                        >
                          {({ getFieldValue }) => (
                            <Text type="secondary">
                              {yearlyPriceMonthlyDisplay(
                                getFieldValue("price_yearly"),
                              )}
                            </Text>
                          )}
                        </Form.Item>
                      </Space>
                    </Form.Item>
                  </Col>
                  <Col {...fieldCol}>
                    <Form.Item name="trial_days" label="Trial days">
                      <InputNumber
                        min={0}
                        step={1}
                        precision={0}
                        style={compactInputStyle}
                      />
                    </Form.Item>
                  </Col>
                  <Col {...fieldCol}>
                    <Form.Item
                      name="store_visible"
                      label="Purchase visibility"
                      valuePropName="checked"
                    >
                      <Checkbox>
                        Show in public pricing and purchase UI
                      </Checkbox>
                    </Form.Item>
                  </Col>
                  <Col {...fieldCol}>
                    <Form.Item
                      name="team_visible"
                      label="Team license"
                      valuePropName="checked"
                    >
                      <Checkbox>Available for team licenses</Checkbox>
                    </Form.Item>
                  </Col>
                  <Col {...fieldCol}>
                    <Form.Item
                      name="course_store_visible"
                      label="Course purchase"
                      valuePropName="checked"
                    >
                      <Checkbox>
                        Available for course student memberships
                      </Checkbox>
                    </Form.Item>
                  </Col>
                  <Col {...wideFieldCol}>
                    <Form.Item
                      name="course_allowed_domains"
                      label="Course allowed instructor domains"
                      extra="Optional. If set, only instructors whose current email address is verified and matches one of these domains can select this tier for student course memberships. Use example.edu for exact domains or *.example.edu for subdomains."
                    >
                      <Select
                        mode="tags"
                        placeholder="ucla.edu, *.school.edu"
                        tokenSeparators={[",", ";", " ", "\n"]}
                        style={{ width: "100%" }}
                      />
                    </Form.Item>
                  </Col>
                  <Col {...fieldCol}>
                    <Form.Item name="course_price" label="Course price">
                      <InputNumber
                        min={0}
                        step={1}
                        prefix="$"
                        style={compactInputStyle}
                      />
                    </Form.Item>
                  </Col>
                  <Col {...fieldCol}>
                    <Form.Item
                      name="course_duration_days"
                      label="Course duration days"
                    >
                      <InputNumber
                        min={1}
                        step={1}
                        precision={0}
                        style={compactInputStyle}
                      />
                    </Form.Item>
                  </Col>
                  <Col {...fieldCol}>
                    <Form.Item
                      name="course_grace_days"
                      label="Course grace days"
                    >
                      <InputNumber
                        min={0}
                        step={1}
                        precision={0}
                        style={compactInputStyle}
                      />
                    </Form.Item>
                  </Col>
                  <Col {...wideFieldCol}>
                    <Form.Item
                      name="instructor_purchase_visible"
                      label="Instructor purchase"
                      valuePropName="checked"
                      extra="Educational offer: educators with a verified academic email (or an address on the Educator email allow list in site settings) can buy this tier for themselves, by subscription or for one term, even if it is not shown in the public store."
                    >
                      <Checkbox>Available for instructor purchase</Checkbox>
                    </Form.Item>
                  </Col>
                  <Col {...fieldCol}>
                    <Form.Item
                      name="instructor_term_price"
                      label="Instructor term price"
                      extra="Leave empty to offer subscriptions only."
                    >
                      <InputNumber
                        min={0}
                        step={1}
                        prefix="$"
                        style={compactInputStyle}
                      />
                    </Form.Item>
                  </Col>
                  <Col {...fieldCol}>
                    <Form.Item
                      name="instructor_term_days"
                      label="Instructor term days"
                    >
                      <InputNumber
                        min={1}
                        step={1}
                        precision={0}
                        style={compactInputStyle}
                      />
                    </Form.Item>
                  </Col>
                  <Col {...wideFieldCol}>
                    <Form.Item
                      name="store_description"
                      label="Public description"
                      extra="Short public sentence shown on pricing and purchase cards."
                    >
                      <Input.TextArea rows={3} />
                    </Form.Item>
                  </Col>
                  <Col {...wideFieldCol}>
                    <Form.Item
                      name="store_highlights_text"
                      label="Public highlights"
                      extra="One public bullet point per line."
                    >
                      <Input.TextArea rows={3} />
                    </Form.Item>
                  </Col>
                  <Col {...wideFieldCol}>
                    <Form.Item
                      name="site_license_pool_description"
                      label="Site-license pool description"
                      extra="Default plain-language description copied into new site-license pools using this tier."
                    >
                      <Input.TextArea rows={3} />
                    </Form.Item>
                  </Col>
                  <Col xs={24}>
                    <Form.Item name="notes" label="Admin notes">
                      <Input.TextArea rows={2} />
                    </Form.Item>
                  </Col>
                </Row>
              </>
            ),
          })}

          {editorCard({
            title: "Runtime",
            subtitle:
              "The shared-compute promise: memory, disk, host tier, priority, and running project slots.",
            summary: cardSummary((get) =>
              summaryPieces(
                valueText(get("project_default_memory_mb"), " MB RAM"),
                valueText(get("project_default_disk_quota_mb"), " MB disk"),
                `host tier ${get("feature_project_host_tier") ?? "unset"}`,
                `priority ${get("usage_limit_shared_compute_priority") ?? "unset"}`,
                valueText(
                  get("usage_limit_max_sponsored_running_projects"),
                  " running projects",
                ),
                get("feature_project_network") === "allow"
                  ? "internet access"
                  : get("feature_project_network") === "block"
                    ? "no internet access"
                    : undefined,
              ),
            ),
            children: (
              <>
                <Paragraph style={sectionIntroStyle}>
                  CPU is not sold as cores. Use host tier, relative priority,
                  sponsored running projects, and CPU-hour budgets to shape the
                  runtime experience.
                </Paragraph>
                <Row gutter={16}>
                  <Col {...fieldCol}>
                    <Form.Item
                      name="project_default_memory_mb"
                      label="Project RAM limit (MB)"
                      extra={fieldHelp(
                        "Maximum RAM each project gets when started or restarted.",
                      )}
                    >
                      <InputNumber
                        min={0}
                        step={250}
                        style={compactInputStyle}
                      />
                    </Form.Item>
                  </Col>
                  <Col {...fieldCol}>
                    <Form.Item
                      name="project_default_memory_request_mb"
                      label="Project requested RAM (MB)"
                      extra={fieldHelp(
                        "Scheduler request; keep at or below the RAM limit.",
                      )}
                    >
                      <InputNumber
                        min={0}
                        step={250}
                        style={compactInputStyle}
                      />
                    </Form.Item>
                  </Col>
                  <Col {...fieldCol}>
                    <Form.Item
                      name="project_default_disk_quota_mb"
                      label={`${workspaceDefaultsLabel} disk quota (MB)`}
                      extra={fieldHelp(
                        "Per-project disk quota. This is separate from account-wide storage caps.",
                      )}
                    >
                      <InputNumber
                        min={0}
                        step={1000}
                        style={compactInputStyle}
                      />
                    </Form.Item>
                  </Col>
                  <Col {...fieldCol}>
                    <Form.Item
                      name="feature_project_host_tier"
                      label="Project-host tier"
                      extra={fieldHelp(
                        "Tier N can use shared public project hosts up to tier N.",
                      )}
                    >
                      <InputNumber
                        min={0}
                        step={1}
                        precision={0}
                        style={compactInputStyle}
                      />
                    </Form.Item>
                  </Col>
                  <Col {...fieldCol}>
                    <Form.Item
                      name="usage_limit_shared_compute_priority"
                      label="Shared compute priority"
                      extra={fieldHelp(
                        "Relative priority for host admission, eviction, and restart decisions.",
                      )}
                    >
                      <InputNumber
                        min={0}
                        step={1}
                        precision={0}
                        style={compactInputStyle}
                      />
                    </Form.Item>
                  </Col>
                  <Col {...fieldCol}>
                    <Form.Item
                      name="feature_project_network"
                      label="Project internet access"
                      extra={fieldHelp(
                        "Default: only tiers with a positive shared compute priority.",
                      )}
                    >
                      <Select
                        style={compactInputStyle}
                        options={[
                          { value: "default", label: "Default" },
                          { value: "allow", label: "Always" },
                          { value: "block", label: "Never" },
                        ]}
                      />
                    </Form.Item>
                  </Col>
                  <Col {...fieldCol}>
                    <Form.Item
                      name="usage_limit_max_sponsored_running_projects"
                      label="Sponsored running projects"
                      extra={fieldHelp(
                        "Maximum simultaneously starting or running projects sponsored by this account.",
                      )}
                    >
                      <InputNumber
                        min={0}
                        step={1}
                        precision={0}
                        style={compactInputStyle}
                      />
                    </Form.Item>
                  </Col>
                </Row>
              </>
            ),
          })}

          {editorCard({
            title: "Usage Budgets",
            subtitle:
              "Hard-cost and abuse budgets for CPU-hours, egress, AI, storage, projects, snapshots, and backups.",
            summary: cardSummary((get) =>
              summaryPieces(
                `CPU ${get("usage_limit_cpu_5h_hours") ?? "unset"}/${get("usage_limit_cpu_7d_hours") ?? "unset"} h`,
                `egress ${get("usage_limit_egress_5h_gb") ?? "unset"}/${get("usage_limit_egress_7d_gb") ?? "unset"} GB`,
                `AI ${get("ai_limit_units_5h") ?? "unset"}/${get("ai_limit_units_7d") ?? "unset"} units`,
                `projects ${get("usage_limit_max_projects") ?? "unset"}`,
              ),
            ),
            children: (
              <>
                <Paragraph style={sectionIntroStyle}>
                  Egress and AI can create direct cost. CPU-hours primarily
                  drive capacity planning, abuse signals, and project-start
                  admission.
                </Paragraph>
                {fieldGroup({
                  title: "Compute",
                  note: "Rolling CPU-hour budgets are capacity and abuse controls. They do not reserve fixed CPU cores.",
                  children: (
                    <Row gutter={16}>
                      <Col {...wideFieldCol}>
                        <Form.Item
                          name="usage_limit_cpu_5h_hours"
                          label="CPU budget, rolling 5 hours"
                          extra={fieldHelp(
                            "CPU-hours allowed in the last 5 hours before new project starts are blocked.",
                          )}
                        >
                          <InputNumber
                            min={0}
                            step={0.1}
                            addonAfter="CPU-hours"
                            style={compactInputStyle}
                          />
                        </Form.Item>
                      </Col>
                      <Col {...wideFieldCol}>
                        <Form.Item
                          name="usage_limit_cpu_7d_hours"
                          label="CPU budget, rolling 7 days"
                          extra={fieldHelp(
                            "Longer-term CPU-hours budget used for gentle product limits and abuse visibility.",
                          )}
                        >
                          <InputNumber
                            min={0}
                            step={1}
                            addonAfter="CPU-hours"
                            style={compactInputStyle}
                          />
                        </Form.Item>
                      </Col>
                    </Row>
                  ),
                })}
                {fieldGroup({
                  title: "Network Egress",
                  note: "Managed egress is a direct hard-cost and abuse signal. Values are stored as bytes and edited here as GB.",
                  children: (
                    <Row gutter={16}>
                      <Col {...wideFieldCol}>
                        <Form.Item
                          name="usage_limit_egress_5h_gb"
                          label="Egress budget, rolling 5 hours"
                          extra={fieldHelp(
                            "Short-window GB budget for burst control and attack detection.",
                          )}
                        >
                          <InputNumber
                            min={0}
                            step={0.1}
                            addonAfter="GB"
                            style={compactInputStyle}
                          />
                        </Form.Item>
                      </Col>
                      <Col {...wideFieldCol}>
                        <Form.Item
                          name="usage_limit_egress_7d_gb"
                          label="Egress budget, rolling 7 days"
                          extra={fieldHelp(
                            "Long-window GB budget for normal product allowance and cost containment.",
                          )}
                        >
                          <InputNumber
                            min={0}
                            step={0.1}
                            addonAfter="GB"
                            style={compactInputStyle}
                          />
                        </Form.Item>
                      </Col>
                    </Row>
                  ),
                })}
                {fieldGroup({
                  title: "AI",
                  note: "Included AI units are the authoritative site-funded AI budget. 100 units equals US$1 of provider spend. A zero limit disables included AI usage for the tier.",
                  children: (
                    <Row gutter={16}>
                      <Col {...wideFieldCol}>
                        <Form.Item
                          name="ai_limit_units_5h"
                          label="AI units, rolling 5 hours"
                          extra={fieldHelp(
                            "Short-window included AI allowance. 100 units equals US$1 of provider spend.",
                          )}
                        >
                          <InputNumber
                            min={0}
                            step={1}
                            addonAfter="units"
                            style={compactInputStyle}
                          />
                        </Form.Item>
                      </Col>
                      <Col {...wideFieldCol}>
                        <Form.Item
                          name="ai_limit_units_7d"
                          label="AI units, rolling 7 days"
                          extra={fieldHelp(
                            "Weekly included AI allowance. 100 units equals US$1 of provider spend.",
                          )}
                        >
                          <InputNumber
                            min={0}
                            step={1}
                            addonAfter="units"
                            style={compactInputStyle}
                          />
                        </Form.Item>
                      </Col>
                    </Row>
                  ),
                })}
                {fieldGroup({
                  title: "Storage And Project Count",
                  note: "These limits control owned projects and account-wide storage pressure.",
                  children: (
                    <Row gutter={16}>
                      <Col {...fieldCol}>
                        <Form.Item
                          name="usage_limit_total_storage_soft_gb"
                          label="Project file storage soft cap"
                          extra={fieldHelp(
                            "GB soft cap across projects owned by this account before storage-increasing actions are restricted.",
                          )}
                        >
                          <InputNumber
                            min={0}
                            step={0.1}
                            addonAfter="GB"
                            style={compactInputStyle}
                          />
                        </Form.Item>
                      </Col>
                      <Col {...fieldCol}>
                        <Form.Item
                          name="usage_limit_total_storage_hard_gb"
                          label="Project file storage hard cap"
                          extra={fieldHelp(
                            "GB hard cap across projects owned by this account; should be at or above the soft cap.",
                          )}
                        >
                          <InputNumber
                            min={0}
                            step={0.1}
                            addonAfter="GB"
                            style={compactInputStyle}
                          />
                        </Form.Item>
                      </Col>
                      <Col {...fieldCol}>
                        <Form.Item
                          name="usage_limit_max_projects"
                          label="Owned projects"
                          extra={fieldHelp(
                            "Maximum projects this account may own. Collaboration on other projects does not count.",
                          )}
                        >
                          <InputNumber
                            min={0}
                            step={1}
                            precision={0}
                            style={compactInputStyle}
                          />
                        </Form.Item>
                      </Col>
                    </Row>
                  ),
                })}
                {fieldGroup({
                  title: "Retention",
                  note: "Per-project snapshot and backup retention limits.",
                  children: (
                    <Row gutter={16}>
                      <Col {...wideFieldCol}>
                        <Form.Item
                          name="usage_limit_max_snapshots_per_project"
                          label="Snapshots per project"
                          extra={fieldHelp(
                            "Maximum retained snapshots for each project owned by this account.",
                          )}
                        >
                          <InputNumber
                            min={0}
                            step={1}
                            precision={0}
                            style={compactInputStyle}
                          />
                        </Form.Item>
                      </Col>
                      <Col {...wideFieldCol}>
                        <Form.Item
                          name="usage_limit_max_backups_per_project"
                          label="Backups per project"
                          extra={fieldHelp(
                            "Maximum retained backups for each project owned by this account.",
                          )}
                        >
                          <InputNumber
                            min={0}
                            step={1}
                            precision={0}
                            style={compactInputStyle}
                          />
                        </Form.Item>
                      </Col>
                    </Row>
                  ),
                })}
              </>
            ),
          })}

          {editorCard({
            title: "Codex / ACP",
            subtitle: "Durable agent queue, running, and automation limits.",
            summary: cardSummary((get) =>
              summaryPieces(
                `queued/account ${get("usage_limit_acp_max_queued_per_account") ?? "unset"}`,
                `running/account ${get("usage_limit_acp_max_running_per_account") ?? "unset"}`,
                `running/project ${get("usage_limit_acp_max_running_per_project") ?? "unset"}`,
              ),
            ),
            children: (
              <Row gutter={16}>
                <Col {...fieldCol}>
                  <Form.Item
                    name="usage_limit_acp_max_queued_per_account"
                    label="Queued ACP turns / account"
                  >
                    <InputNumber min={0} step={1} precision={0} />
                  </Form.Item>
                </Col>
                <Col {...fieldCol}>
                  <Form.Item
                    name="usage_limit_acp_max_queued_per_thread"
                    label="Queued ACP turns / thread"
                  >
                    <InputNumber min={0} step={1} precision={0} />
                  </Form.Item>
                </Col>
                <Col {...fieldCol}>
                  <Form.Item
                    name="usage_limit_acp_max_running_per_account"
                    label="Running ACP turns / account"
                  >
                    <InputNumber min={0} step={1} precision={0} />
                  </Form.Item>
                </Col>
                <Col {...fieldCol}>
                  <Form.Item
                    name="usage_limit_acp_max_running_per_project"
                    label="Running ACP turns / project"
                  >
                    <InputNumber min={0} step={1} precision={0} />
                  </Form.Item>
                </Col>
                <Col {...fieldCol}>
                  <Form.Item
                    name="usage_limit_acp_max_active_automations_per_project"
                    label="Active sensors / project"
                  >
                    <InputNumber min={0} step={1} precision={0} />
                  </Form.Item>
                </Col>
                <Col {...fieldCol}>
                  <Form.Item
                    name="usage_limit_sensor_min_interval_minutes"
                    label="Sensor minimum interval (minutes)"
                  >
                    <InputNumber min={1} step={1} precision={0} />
                  </Form.Item>
                </Col>
                <Col {...fieldCol}>
                  <Form.Item
                    name="usage_limit_sensor_max_wakes_per_day"
                    label="Sensor wakes / day"
                  >
                    <InputNumber min={0} step={1} precision={0} />
                  </Form.Item>
                </Col>
                <Col {...fieldCol}>
                  <Form.Item
                    name="usage_limit_sensor_max_active_watchers"
                    label="Active watchers / account"
                  >
                    <InputNumber min={0} step={1} precision={0} />
                  </Form.Item>
                </Col>
                <Col {...fieldCol}>
                  <Form.Item
                    name="usage_limit_sensor_max_active_watchers_per_agent"
                    label="Active watchers / agent"
                  >
                    <InputNumber min={0} step={1} precision={0} />
                  </Form.Item>
                </Col>
                <Col {...fieldCol}>
                  <Form.Item
                    name="usage_limit_agent_memory_max_notes"
                    label="Agent memory notes / account"
                  >
                    <InputNumber min={0} step={1} precision={0} />
                  </Form.Item>
                </Col>
                <Col {...fieldCol}>
                  <Form.Item
                    name="usage_limit_agent_memory_max_mb"
                    label="Agent memory MB / account"
                  >
                    <InputNumber min={0} step={1} precision={0} />
                  </Form.Item>
                </Col>
              </Row>
            ),
          })}

          {editorCard({
            title: "Dedicated Hosts",
            subtitle:
              "Dedicated-host entitlement and spending guardrails for prepaid and credit usage.",
            summary: cardSummary((get) =>
              summaryPieces(
                get("feature_create_hosts")
                  ? "host creation enabled"
                  : "host creation disabled",
                `credit ${get("usage_limit_credit_spend_limit_5h_usd") ?? "unset"}/${get("usage_limit_credit_spend_limit_7d_usd") ?? "unset"} USD`,
                `prepaid ${get("usage_limit_prepaid_host_usage_limit_5h_usd") ?? "unset"}/${get("usage_limit_prepaid_host_usage_limit_7d_usd") ?? "unset"} USD`,
              ),
            ),
            children: (
              <>
                <Paragraph style={sectionIntroStyle}>
                  These fields control whether a tier can create dedicated
                  project hosts and how much spend can happen in rolling
                  windows.
                </Paragraph>
                <Row gutter={16}>
                  <Col {...fieldCol}>
                    <Form.Item
                      name="feature_create_hosts"
                      label="Dedicated host creation"
                      valuePropName="checked"
                    >
                      <Checkbox>
                        Can create/rent dedicated project hosts
                      </Checkbox>
                    </Form.Item>
                  </Col>
                  <Col {...fieldCol}>
                    <Form.Item
                      name="usage_limit_credit_spend_limit_5h_usd"
                      label="Credit spend 5h ($)"
                    >
                      <InputNumber min={0} step={1} style={compactInputStyle} />
                    </Form.Item>
                  </Col>
                  <Col {...fieldCol}>
                    <Form.Item
                      name="usage_limit_credit_spend_limit_7d_usd"
                      label="Credit spend 7d ($)"
                    >
                      <InputNumber min={0} step={1} style={compactInputStyle} />
                    </Form.Item>
                  </Col>
                  <Col {...fieldCol}>
                    <Form.Item
                      name="usage_limit_prepaid_host_usage_limit_5h_usd"
                      label="Prepaid spend 5h ($)"
                    >
                      <InputNumber min={0} step={1} style={compactInputStyle} />
                    </Form.Item>
                  </Col>
                  <Col {...fieldCol}>
                    <Form.Item
                      name="usage_limit_prepaid_host_usage_limit_7d_usd"
                      label="Prepaid spend 7d ($)"
                    >
                      <InputNumber min={0} step={1} style={compactInputStyle} />
                    </Form.Item>
                  </Col>
                  <Col {...fieldCol}>
                    <Form.Item
                      name="usage_limit_cloud_home_max_volumes"
                      label="VM cloud drives / account"
                    >
                      <InputNumber
                        min={0}
                        step={1}
                        precision={0}
                        style={compactInputStyle}
                      />
                    </Form.Item>
                  </Col>
                  <Col {...fieldCol}>
                    <Form.Item
                      name="usage_limit_cloud_home_max_gb"
                      label="VM cloud drive size (GB)"
                    >
                      <InputNumber
                        min={0}
                        step={1}
                        precision={0}
                        style={compactInputStyle}
                      />
                    </Form.Item>
                  </Col>
                </Row>
              </>
            ),
          })}

          {editorCard({
            title: "Financial Risk",
            subtitle:
              "Advisory hard-cost and capacity model for deciding whether this tier fits its price point.",
            summary: (
              <Form.Item noStyle shouldUpdate>
                {({ getFieldValue }) => {
                  const analysis = analyzeMembershipTierPricingRisk(
                    pricingInputFromForm(getFieldValue),
                    pricingAssumptions,
                  );
                  return (
                    <Text type="secondary" style={{ fontSize: "13px" }}>
                      {summaryPieces(
                        `hard cost ${currency(analysis.hardCosts.totalMonthlyUsd)} / mo`,
                        `budget ${currency(analysis.targetHardCostBudgetUsd)} / mo`,
                        `${formattedNumber(analysis.capacity.averageCpuEntitlement, 2)} avg CPU`,
                      )}
                    </Text>
                  );
                }}
              </Form.Item>
            ),
            children: (
              <Form.Item noStyle shouldUpdate>
                {({ getFieldValue }) => {
                  const maxPricingInput = pricingInputFromForm(getFieldValue);
                  const analysis = analyzeMembershipTierPricingRisk(
                    maxPricingInput,
                    pricingAssumptions,
                  );
                  const expectedInput = expectedPricingInput(
                    maxPricingInput,
                    expectedUsageEstimate,
                  );
                  const expectedAnalysis = analyzeMembershipTierPricingRisk(
                    expectedInput,
                    pricingAssumptions,
                  );
                  const monthlyScale =
                    MEMBERSHIP_TIER_PRICING_DAYS_PER_MONTH /
                    MEMBERSHIP_TIER_PRICING_DAYS_PER_WEEK;
                  const usageScalePopover = (
                    <Popover
                      content={
                        <div style={{ maxWidth: "260px" }}>
                          Weekly limits are scaled by{" "}
                          {MEMBERSHIP_TIER_PRICING_DAYS_PER_MONTH} /{" "}
                          {MEMBERSHIP_TIER_PRICING_DAYS_PER_WEEK} ={" "}
                          {formattedNumber(monthlyScale, 2)} to estimate an
                          average month.
                        </div>
                      }
                    >
                      <Button size="small" type="text" style={{ padding: 0 }}>
                        ?
                      </Button>
                    </Popover>
                  );
                  const costRows = [
                    {
                      key: "ai",
                      name: "AI allowance",
                      hardLimit: monthlyFromWeeklyLabel(
                        maxPricingInput.aiUnits7d,
                        "units",
                      ),
                      maxCost: analysis.hardCosts.aiMonthlyUsd,
                      expectedLimit: monthlyFromWeeklyLabel(
                        expectedInput.aiUnits7d,
                        "units",
                      ),
                      expectedCost: expectedAnalysis.hardCosts.aiMonthlyUsd,
                      scaled: true,
                    },
                    {
                      key: "egress",
                      name: "Network egress allowance",
                      hardLimit: monthlyFromWeeklyLabel(
                        maxPricingInput.egress7dGb,
                        "GB",
                      ),
                      maxCost: analysis.hardCosts.egressMonthlyUsd,
                      expectedLimit: monthlyFromWeeklyLabel(
                        expectedInput.egress7dGb,
                        "GB",
                      ),
                      expectedCost: expectedAnalysis.hardCosts.egressMonthlyUsd,
                      scaled: true,
                    },
                    {
                      key: "project-storage",
                      name: "Project file storage hard cap",
                      hardLimit: monthlyStorageLabel(
                        maxPricingInput.projectStorageHardCapGb,
                      ),
                      maxCost: analysis.hardCosts.projectStorageMonthlyUsd,
                      expectedLimit: monthlyStorageLabel(
                        expectedInput.projectStorageHardCapGb,
                      ),
                      expectedCost:
                        expectedAnalysis.hardCosts.projectStorageMonthlyUsd,
                    },
                    {
                      key: "blob-storage",
                      name: "R2/blob storage",
                      hardLimit: monthlyStorageLabel(
                        maxPricingInput.blobStorageGb,
                      ),
                      maxCost: analysis.hardCosts.blobStorageMonthlyUsd,
                      expectedLimit: monthlyStorageLabel(
                        expectedInput.blobStorageGb,
                      ),
                      expectedCost:
                        expectedAnalysis.hardCosts.blobStorageMonthlyUsd,
                    },
                    {
                      key: "rootfs-storage",
                      name: "Rootfs storage",
                      hardLimit: monthlyStorageLabel(
                        maxPricingInput.rootfsStorageGb,
                      ),
                      maxCost: analysis.hardCosts.rootfsStorageMonthlyUsd,
                      expectedLimit: monthlyStorageLabel(
                        expectedInput.rootfsStorageGb,
                      ),
                      expectedCost:
                        expectedAnalysis.hardCosts.rootfsStorageMonthlyUsd,
                    },
                    {
                      key: "spot-cpu",
                      name: "Spot CPU QoS estimate",
                      hardLimit: "No hard limit",
                      maxCost: 0,
                      expectedLimit: monthlyUsageLabel(
                        expectedInput.spotCpuHoursMonthly,
                        "CPU-h",
                      ),
                      expectedCost:
                        expectedAnalysis.hardCosts.spotCpuMonthlyUsd,
                    },
                    {
                      key: "spot-ram",
                      name: "Spot RAM QoS estimate",
                      hardLimit: "No hard limit",
                      maxCost: 0,
                      expectedLimit: monthlyUsageLabel(
                        expectedInput.spotRamGbHoursMonthly,
                        "GB-h",
                      ),
                      expectedCost:
                        expectedAnalysis.hardCosts.spotRamMonthlyUsd,
                    },
                    {
                      key: "standard-cpu",
                      name: "Standard CPU QoS estimate",
                      hardLimit: "No hard limit",
                      maxCost: 0,
                      expectedLimit: monthlyUsageLabel(
                        expectedInput.standardCpuHoursMonthly,
                        "CPU-h",
                      ),
                      expectedCost:
                        expectedAnalysis.hardCosts.standardCpuMonthlyUsd,
                    },
                    {
                      key: "standard-ram",
                      name: "Standard RAM QoS estimate",
                      hardLimit: "No hard limit",
                      maxCost: 0,
                      expectedLimit: monthlyUsageLabel(
                        expectedInput.standardRamGbHoursMonthly,
                        "GB-h",
                      ),
                      expectedCost:
                        expectedAnalysis.hardCosts.standardRamMonthlyUsd,
                    },
                  ];
                  const customerMonthlyUsd =
                    analysis.monthlyRevenueUsd > 0
                      ? analysis.monthlyRevenueUsd
                      : analysis.annualizedMonthlyRevenueUsd;
                  const expectedCostMonthlyUsd =
                    expectedAnalysis.hardCosts.totalMonthlyUsd;
                  const expectedProfitLossUsd =
                    customerMonthlyUsd - expectedCostMonthlyUsd;
                  const exposureUsd = Math.max(
                    0,
                    analysis.hardCosts.totalMonthlyUsd - customerMonthlyUsd,
                  );
                  const ratioWidth = (value: number) =>
                    `${Math.min(100, Math.max(0, Math.round(value * 100)))}%`;
                  const relativeToRevenue = (value: number) =>
                    customerMonthlyUsd > 0
                      ? Math.abs(value) / customerMonthlyUsd
                      : 0;
                  const economicsBar = ({
                    label,
                    value,
                    color,
                  }: {
                    label: string;
                    value: number;
                    color: string;
                  }) => (
                    <div>
                      <div
                        style={{
                          display: "flex",
                          justifyContent: "space-between",
                          gap: "12px",
                          fontSize: "12px",
                          color: UI_COLORS.secondary,
                        }}
                      >
                        <span>{label}</span>
                        <span>
                          {customerMonthlyUsd > 0
                            ? `${formattedPercent(
                                Math.abs(value) / customerMonthlyUsd,
                              )} of revenue`
                            : "no revenue"}
                        </span>
                      </div>
                      <div
                        style={{
                          height: "8px",
                          borderRadius: "999px",
                          background: UI_COLORS.border,
                          overflow: "hidden",
                        }}
                      >
                        <div
                          style={{
                            height: "100%",
                            width: ratioWidth(relativeToRevenue(value)),
                            background: color,
                          }}
                        />
                      </div>
                    </div>
                  );
                  const costAccountingTable = (
                    <div
                      style={{
                        overflowX: "auto",
                        border: `1px solid ${UI_COLORS.border}`,
                        borderRadius: "10px",
                        background:
                          "var(--membership-panel, rgba(255,255,255,0.82))",
                      }}
                    >
                      <table
                        style={{
                          width: "100%",
                          borderCollapse: "collapse",
                          minWidth: "860px",
                        }}
                      >
                        <thead>
                          <tr>
                            <th style={costTableHeaderStyle}>Name</th>
                            <th
                              style={{
                                ...costTableHeaderStyle,
                                textAlign: "right",
                              }}
                            >
                              Hard limit / month {usageScalePopover}
                            </th>
                            <th
                              style={{
                                ...costTableHeaderStyle,
                                textAlign: "right",
                              }}
                            >
                              Max cost
                            </th>
                            <th
                              style={{
                                ...costTableHeaderStyle,
                                textAlign: "right",
                              }}
                            >
                              Expected / month {usageScalePopover}
                            </th>
                            <th
                              style={{
                                ...costTableHeaderStyle,
                                textAlign: "right",
                              }}
                            >
                              Expected cost
                            </th>
                          </tr>
                        </thead>
                        <tbody>
                          {costRows.map((row) => (
                            <tr key={row.key}>
                              <td style={costTableCellStyle}>
                                <Text>{row.name}</Text>
                                {row.scaled && (
                                  <div
                                    style={{
                                      color: UI_COLORS.secondary,
                                      fontSize: "12px",
                                    }}
                                  >
                                    7-day allowance ×{" "}
                                    {formattedNumber(monthlyScale, 2)}
                                  </div>
                                )}
                              </td>
                              <td style={costTableNumberCellStyle}>
                                {row.hardLimit}
                              </td>
                              <td style={costTableNumberCellStyle}>
                                {currency(row.maxCost)}
                              </td>
                              <td style={costTableNumberCellStyle}>
                                {row.expectedLimit}
                              </td>
                              <td style={costTableNumberCellStyle}>
                                {currency(row.expectedCost)}
                              </td>
                            </tr>
                          ))}
                          <tr>
                            <td
                              style={{
                                ...costTableCellStyle,
                                borderTop: `2px solid ${UI_COLORS.border}`,
                                fontWeight: 700,
                              }}
                            >
                              Total modeled cost
                            </td>
                            <td
                              style={{
                                ...costTableNumberCellStyle,
                                borderTop: `2px solid ${UI_COLORS.border}`,
                              }}
                            />
                            <td
                              style={{
                                ...costTableNumberCellStyle,
                                borderTop: `2px solid ${UI_COLORS.border}`,
                                fontWeight: 700,
                              }}
                            >
                              {currency(analysis.hardCosts.totalMonthlyUsd)}
                            </td>
                            <td
                              style={{
                                ...costTableNumberCellStyle,
                                borderTop: `2px solid ${UI_COLORS.border}`,
                              }}
                            />
                            <td
                              style={{
                                ...costTableNumberCellStyle,
                                borderTop: `2px solid ${UI_COLORS.border}`,
                                fontWeight: 700,
                              }}
                            >
                              {currency(
                                expectedAnalysis.hardCosts.totalMonthlyUsd,
                              )}
                            </td>
                          </tr>
                        </tbody>
                      </table>
                    </div>
                  );
                  const unitEconomicsSummary = (
                    <div
                      style={{
                        display: "grid",
                        gridTemplateColumns: "minmax(320px, 520px) 1fr",
                        gap: "16px",
                        margin: "14px 0 18px",
                      }}
                    >
                      <div
                        style={{
                          border: `1px solid ${UI_COLORS.border}`,
                          borderRadius: "10px",
                          overflow: "hidden",
                          background:
                            "var(--membership-panel, rgba(255,255,255,0.82))",
                        }}
                      >
                        <table
                          style={{
                            width: "100%",
                            borderCollapse: "collapse",
                          }}
                        >
                          <tbody>
                            {[
                              {
                                label: "Customer pays / month",
                                value: customerMonthlyUsd,
                                color: undefined,
                              },
                              {
                                label: "Expected cost / month",
                                value: expectedCostMonthlyUsd,
                                color: undefined,
                              },
                              {
                                label: "Expected profit/loss",
                                value: expectedProfitLossUsd,
                                color:
                                  expectedProfitLossUsd >= 0
                                    ? COLORS.BS_GREEN_D
                                    : UI_COLORS.danger,
                              },
                              {
                                label:
                                  "Exposure: maximum possible loss / month",
                                value: exposureUsd,
                                color:
                                  exposureUsd > 0
                                    ? UI_COLORS.danger
                                    : UI_COLORS.secondary,
                              },
                            ].map((row) => (
                              <tr key={row.label}>
                                <td style={costTableCellStyle}>{row.label}</td>
                                <td
                                  style={{
                                    ...costTableNumberCellStyle,
                                    color: row.color,
                                    fontWeight: row.color ? 700 : 400,
                                  }}
                                >
                                  {currency(row.value)}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                      <Space vertical style={{ width: "100%" }}>
                        {economicsBar({
                          label:
                            expectedProfitLossUsd >= 0
                              ? "Expected profit"
                              : "Expected loss",
                          value: expectedProfitLossUsd,
                          color:
                            expectedProfitLossUsd >= 0
                              ? COLORS.BS_GREEN
                              : UI_COLORS.danger,
                        })}
                        {economicsBar({
                          label: "Worst-case exposure",
                          value: exposureUsd,
                          color:
                            exposureUsd > 0
                              ? UI_COLORS.danger
                              : UI_COLORS.border,
                        })}
                      </Space>
                    </div>
                  );
                  return (
                    <>
                      <Paragraph style={sectionIntroStyle}>
                        This card does not block saving. It turns tier limits
                        into a rough monthly hard-cost exposure and shared-pool
                        pressure estimate so admins can reason about price
                        points.
                      </Paragraph>
                      {fieldGroup({
                        title: "Monthly Cost Accounting",
                        note: "Enter realistic expected usage for this tier. Expected values are advisory, saved with the tier when you click Save, and bounded by configured tier maxima where a maximum exists. CPU/RAM rows model quality-of-service capacity, not a hard user-visible limit.",
                        children: (
                          <>
                            {costAccountingTable}
                            {unitEconomicsSummary}
                            <Row gutter={16}>
                              <Col {...fieldCol}>
                                {expectedUsageInput(
                                  "aiUnits7d",
                                  "Expected AI units / 7d",
                                  maxPricingInput.aiUnits7d,
                                  {
                                    step: 1,
                                    addonAfter: "units",
                                  },
                                )}
                              </Col>
                              <Col {...fieldCol}>
                                {expectedUsageInput(
                                  "egress7dGb",
                                  "Expected egress / 7d",
                                  maxPricingInput.egress7dGb,
                                  {
                                    step: 0.1,
                                    addonAfter: "GB",
                                  },
                                )}
                              </Col>
                              <Col {...fieldCol}>
                                {expectedUsageInput(
                                  "projectStorageHardCapGb",
                                  "Expected project file storage",
                                  maxPricingInput.projectStorageHardCapGb,
                                  {
                                    step: 0.1,
                                    addonAfter: "GB",
                                  },
                                )}
                              </Col>
                              <Col {...fieldCol}>
                                {expectedUsageInput(
                                  "blobStorageGb",
                                  "Expected R2/blob storage",
                                  maxPricingInput.blobStorageGb,
                                  {
                                    step: 0.1,
                                    addonAfter: "GB",
                                  },
                                )}
                              </Col>
                              <Col {...fieldCol}>
                                {expectedUsageInput(
                                  "rootfsStorageGb",
                                  "Expected rootfs storage",
                                  maxPricingInput.rootfsStorageGb,
                                  {
                                    step: 0.1,
                                    addonAfter: "GB",
                                  },
                                )}
                              </Col>
                              <Col {...fieldCol}>
                                {expectedUsageInput(
                                  "spotCpuHoursMonthly",
                                  "Expected spot CPU / month",
                                  undefined,
                                  {
                                    step: 1,
                                    addonAfter: "CPU-h",
                                    unbounded: true,
                                    extra:
                                      "QoS capacity assumption. Example: 50 CPU-hours/month on spot hosts.",
                                  },
                                )}
                              </Col>
                              <Col {...fieldCol}>
                                {expectedUsageInput(
                                  "spotRamGbHoursMonthly",
                                  "Expected spot RAM / month",
                                  undefined,
                                  {
                                    step: 1,
                                    addonAfter: "GB-h",
                                    unbounded: true,
                                    extra:
                                      "RAM GB-hours/month on spot hosts. Example: 100 GB-hours/month.",
                                  },
                                )}
                              </Col>
                              <Col {...fieldCol}>
                                {expectedUsageInput(
                                  "standardCpuHoursMonthly",
                                  "Expected standard CPU / month",
                                  undefined,
                                  {
                                    step: 1,
                                    addonAfter: "CPU-h",
                                    unbounded: true,
                                    extra:
                                      "QoS capacity expected on standard, non-spot hosts.",
                                  },
                                )}
                              </Col>
                              <Col {...fieldCol}>
                                {expectedUsageInput(
                                  "standardRamGbHoursMonthly",
                                  "Expected standard RAM / month",
                                  undefined,
                                  {
                                    step: 1,
                                    addonAfter: "GB-h",
                                    unbounded: true,
                                    extra:
                                      "RAM GB-hours/month expected on standard, non-spot hosts.",
                                  },
                                )}
                              </Col>
                            </Row>
                            <Button
                              style={{ marginTop: "12px" }}
                              onClick={resetExpectedUsageEstimate}
                            >
                              Clear expected usage estimates
                            </Button>
                          </>
                        ),
                      })}
                      {fieldGroup({
                        title: "Risk Snapshot",
                        note: "Hard-cost exposure assumes the configured limits are fully used. CPU/RAM QoS cost only appears in the expected column above because it is a capacity planning assumption, not a hard project-start cap.",
                        children: (
                          <>
                            <Row gutter={[16, 16]}>
                              <Col xs={24} md={12} xl={6}>
                                {riskMetric(
                                  "Modeled hard cost",
                                  currency(analysis.hardCosts.totalMonthlyUsd),
                                )}
                              </Col>
                              <Col xs={24} md={12} xl={6}>
                                {riskMetric(
                                  "Target hard-cost budget",
                                  currency(analysis.targetHardCostBudgetUsd),
                                  `price × ${formattedPercent(
                                    Math.max(
                                      0,
                                      1 -
                                        pricingAssumptions.targetGrossMargin -
                                        pricingAssumptions.overheadReserve,
                                    ),
                                  )}`,
                                )}
                              </Col>
                              <Col xs={24} md={12} xl={6}>
                                {riskMetric(
                                  "Budget remaining",
                                  currency(
                                    analysis.margin.hardCostBudgetRemainingUsd,
                                  ),
                                )}
                              </Col>
                              <Col xs={24} md={12} xl={6}>
                                {riskMetric(
                                  "Budget used",
                                  formattedPercent(
                                    analysis.margin.hardCostRatio,
                                  ),
                                )}
                              </Col>
                              <Col xs={24} md={12} xl={6}>
                                {riskMetric(
                                  "Average CPUs if fully used",
                                  `${formattedNumber(
                                    analysis.capacity.averageCpuEntitlement,
                                    2,
                                  )} CPUs`,
                                  `monthly CPU-hours ÷ ${formattedNumber(
                                    MEMBERSHIP_TIER_PRICING_HOURS_PER_MONTH,
                                    0,
                                  )}`,
                                )}
                              </Col>
                              <Col xs={24} md={12} xl={6}>
                                {riskMetric(
                                  "Monthly CPU allowance",
                                  `${formattedNumber(
                                    analysis.capacity.cpuHoursMonthlyBudget,
                                    0,
                                  )} h`,
                                  `7-day CPU budget × ${formattedNumber(
                                    monthlyScale,
                                    2,
                                  )}`,
                                )}
                              </Col>
                              <Col xs={24} md={12} xl={6}>
                                {riskMetric(
                                  "Modeled active project RAM",
                                  `${formattedNumber(
                                    analysis.capacity.activeProjectRamGb,
                                    1,
                                  )} GB`,
                                  `${formattedNumber(
                                    analysis.capacity.modeledActiveProjects,
                                    1,
                                  )} active project(s) × project RAM`,
                                )}
                              </Col>
                              <Col xs={24} md={12} xl={6}>
                                {riskMetric(
                                  "RAM capacity target",
                                  `${formattedNumber(
                                    analysis.capacity.sharedHostRamUserShare,
                                    1,
                                  )} GB RAM`,
                                  "host RAM × RAM oversubscription",
                                )}
                              </Col>
                            </Row>
                            <Space
                              vertical
                              style={{ width: "100%", marginTop: "16px" }}
                            >
                              {analysis.messages.map((message, index) => (
                                <Alert
                                  key={index}
                                  showIcon
                                  type={riskSeverityType(message.severity)}
                                  title={message.message}
                                />
                              ))}
                            </Space>
                          </>
                        ),
                      })}
                      {fieldGroup({
                        title: "Assumptions",
                        note: "Saved in this browser. Use the main Site Settings page later if these should become shared global defaults for all admins.",
                        children: (
                          <>
                            <Row gutter={16}>
                              <Col {...fieldCol}>
                                {assumptionInput(
                                  "targetGrossMargin",
                                  "Target gross margin",
                                  {
                                    multiplier: 100,
                                    step: 1,
                                    addonAfter: "%",
                                    extra:
                                      "Revenue fraction that must remain after modeled direct costs and overhead.",
                                  },
                                )}
                              </Col>
                              <Col {...fieldCol}>
                                {assumptionInput(
                                  "overheadReserve",
                                  "Overhead reserve",
                                  {
                                    multiplier: 100,
                                    step: 1,
                                    addonAfter: "%",
                                    extra:
                                      "Revenue fraction reserved for support, payment fees, and operations. Target hard-cost budget = price × (100% - margin - overhead).",
                                  },
                                )}
                              </Col>
                              <Col {...fieldCol}>
                                {assumptionInput(
                                  "aiUnitCostUsd",
                                  "AI unit cost",
                                  {
                                    step: 0.001,
                                    addonAfter: "$/unit",
                                  },
                                )}
                              </Col>
                              <Col {...fieldCol}>
                                {assumptionInput(
                                  "egressCostPerGb",
                                  "Egress cost",
                                  {
                                    step: 0.001,
                                    addonAfter: "$/GB",
                                  },
                                )}
                              </Col>
                              <Col {...fieldCol}>
                                {assumptionInput(
                                  "projectStorageCostPerGbMonth",
                                  "Project file storage cost",
                                  {
                                    step: 0.001,
                                    addonAfter: "$/GB-mo",
                                    extra:
                                      "Cost basis for the project file storage hard cap across owned projects.",
                                  },
                                )}
                              </Col>
                              <Col {...fieldCol}>
                                {assumptionInput(
                                  "blobStorageCostPerGbMonth",
                                  "R2/blob storage cost",
                                  {
                                    step: 0.001,
                                    addonAfter: "$/GB-mo",
                                  },
                                )}
                              </Col>
                              <Col {...fieldCol}>
                                {assumptionInput(
                                  "rootfsStorageCostPerGbMonth",
                                  "Rootfs storage cost",
                                  {
                                    step: 0.001,
                                    addonAfter: "$/GB-mo",
                                  },
                                )}
                              </Col>
                              <Col {...fieldCol}>
                                {assumptionInput(
                                  "spotCpuCostPerMonth",
                                  "Spot CPU cost",
                                  {
                                    step: 0.1,
                                    addonAfter: "$/CPU-mo",
                                    extra:
                                      "Provider cost for one spot vCPU-month before utilization adjustment.",
                                  },
                                )}
                              </Col>
                              <Col {...fieldCol}>
                                {assumptionInput(
                                  "spotRamGbCostPerMonth",
                                  "Spot RAM cost",
                                  {
                                    step: 0.1,
                                    addonAfter: "$/GB-mo",
                                    extra:
                                      "Provider cost for one spot RAM GB-month before utilization adjustment.",
                                  },
                                )}
                              </Col>
                              <Col {...fieldCol}>
                                {assumptionInput(
                                  "standardCpuCostPerMonth",
                                  "Standard CPU cost",
                                  {
                                    step: 0.1,
                                    addonAfter: "$/CPU-mo",
                                    extra:
                                      "Provider cost for one standard vCPU-month before utilization adjustment.",
                                  },
                                )}
                              </Col>
                              <Col {...fieldCol}>
                                {assumptionInput(
                                  "standardRamGbCostPerMonth",
                                  "Standard RAM cost",
                                  {
                                    step: 0.1,
                                    addonAfter: "$/GB-mo",
                                    extra:
                                      "Provider cost for one standard RAM GB-month before utilization adjustment.",
                                  },
                                )}
                              </Col>
                              <Col {...fieldCol}>
                                {assumptionInput(
                                  "averageCpuUtilization",
                                  "Average VM CPU utilization",
                                  {
                                    multiplier: 100,
                                    step: 1,
                                    addonAfter: "%",
                                    extra:
                                      "Effective unit CPU price divides provider CPU cost by this utilization.",
                                  },
                                )}
                              </Col>
                              <Col {...fieldCol}>
                                {assumptionInput(
                                  "averageRamUtilization",
                                  "Average VM RAM utilization",
                                  {
                                    multiplier: 100,
                                    step: 1,
                                    addonAfter: "%",
                                    extra:
                                      "Effective unit RAM price divides provider RAM cost by this utilization.",
                                  },
                                )}
                              </Col>
                              <Col {...fieldCol}>
                                {assumptionInput(
                                  "sharedHostUsableRamGb",
                                  "Shared host usable RAM",
                                  {
                                    step: 1,
                                    addonAfter: "GB",
                                    extra:
                                      "Capacity reference for RAM pressure; not counted as direct hard-cost exposure.",
                                  },
                                )}
                              </Col>
                              <Col {...fieldCol}>
                                {assumptionInput(
                                  "sharedHostUsableVcpu",
                                  "Shared host usable CPU",
                                  {
                                    step: 1,
                                    addonAfter: "vCPU",
                                    extra:
                                      "Capacity reference for CPU pressure; not counted as direct hard-cost exposure.",
                                  },
                                )}
                              </Col>
                              <Col {...fieldCol}>
                                {assumptionInput(
                                  "targetRamOversubscription",
                                  "RAM oversubscription",
                                  {
                                    step: 0.1,
                                    addonAfter: "x",
                                    extra:
                                      "How many users' active project RAM can reasonably share one host.",
                                  },
                                )}
                              </Col>
                              <Col {...fieldCol}>
                                {assumptionInput(
                                  "targetCpuOversubscription",
                                  "CPU oversubscription",
                                  {
                                    step: 0.5,
                                    addonAfter: "x",
                                    extra:
                                      "How many average-CPU promises can reasonably share one host.",
                                  },
                                )}
                              </Col>
                              <Col {...fieldCol}>
                                {assumptionInput(
                                  "activeProjectConcurrency",
                                  "Assumed active projects",
                                  {
                                    step: 0.1,
                                    addonAfter: "projects",
                                    extra:
                                      "Used for modeled active project RAM; capped by the tier's sponsored running-project limit when that limit is set.",
                                  },
                                )}
                              </Col>
                            </Row>
                            <Button onClick={resetPricingAssumptions}>
                              Reset pricing assumptions
                            </Button>
                          </>
                        ),
                      })}
                    </>
                  );
                }}
              </Form.Item>
            ),
          })}

          {editorCard({
            title: "Advanced JSON",
            subtitle:
              "Escape hatch for fields that are not modeled yet. Prefer the cards above for ordinary tier decisions.",
            summary: hasJsonErrors ? (
              <Text type="danger" style={{ fontSize: "13px" }}>
                JSON errors
              </Text>
            ) : (
              <Text type="secondary" style={{ fontSize: "13px" }}>
                raw entitlements and compatibility fields
              </Text>
            ),
            defaultCollapsed: true,
            children: (
              <>
                <Paragraph style={sectionIntroStyle}>
                  Only keys without their own field above appear here; set those
                  keys in their fields. Removed legacy project-default fields
                  are stripped on save and export.
                </Paragraph>
                <Row gutter={16}>
                  <Col {...wideFieldCol}>
                    <Form.Item name="features" label="Features JSON">
                      <JsonObjectEditor
                        emptyHint="No feature flags yet."
                        onErrorChange={(err) =>
                          updateJsonError("features", err)
                        }
                      />
                    </Form.Item>
                  </Col>
                  <Col {...wideFieldCol}>
                    <Form.Item
                      name="project_defaults"
                      label="Project defaults JSON"
                    >
                      <JsonObjectEditor
                        emptyHint="No default quotas set."
                        onErrorChange={(err) =>
                          updateJsonError("project_defaults", err)
                        }
                      />
                    </Form.Item>
                  </Col>
                  <Col {...wideFieldCol}>
                    <Form.Item name="ai_limits" label="AI limits JSON">
                      <JsonObjectEditor
                        emptyHint="No AI limits defined."
                        onErrorChange={(err) =>
                          updateJsonError("ai_limits", err)
                        }
                      />
                    </Form.Item>
                  </Col>
                  <Col {...wideFieldCol}>
                    <Form.Item name="usage_limits" label="Usage limits JSON">
                      <JsonObjectEditor
                        emptyHint="No shared-host usage limits configured."
                        onErrorChange={(err) =>
                          updateJsonError("usage_limits", err)
                        }
                      />
                    </Form.Item>
                  </Col>
                </Row>
              </>
            ),
          })}

          <Form.Item>
            <Space.Compact>
              <Button
                type="primary"
                htmlType="submit"
                disabled={hasJsonErrors}
                loading={saving}
              >
                Save
              </Button>
              <Button
                htmlType="button"
                onClick={() => {
                  if (editing != null) {
                    form.setFieldsValue(tierToFormValues(editing));
                  } else {
                    form.resetFields();
                  }
                }}
              >
                Reset
              </Button>
              {editingExisting ? (
                <Button
                  htmlType="button"
                  onClick={() => openDuplicateTierModal()}
                >
                  <Icon name="copy" /> Duplicate
                </Button>
              ) : null}
              <Button htmlType="button" onClick={() => set_editing(null)}>
                Cancel
              </Button>
            </Space.Compact>
            {hasJsonErrors && (
              <div style={{ marginTop: "8px" }}>
                <Text type="danger">
                  Fix errors in JSON fields before saving.
                </Text>
              </div>
            )}
          </Form.Item>
        </Form>
      </>
    );
  }

  async function duplicateTierFromModal(): Promise<void> {
    if (editing == null) return;
    try {
      const values = await duplicateTierForm.validateFields();
      const duplicate = await duplicate_tier({
        id: values.id,
        source: editing,
      });
      if (duplicate == null) return;
      setDuplicateTierOpen(false);
      duplicateTierForm.resetFields();
      form.resetFields();
      form.setFieldsValue(tierToFormValues(duplicate));
      set_editing(duplicate);
    } catch (err) {
      if (err?.errorFields != null) return;
      const message = err?.message ?? String(err);
      set_error(message);
      if (message.includes("already exists")) {
        duplicateTierForm.setFields([{ name: "id", errors: [message] }]);
      }
    }
  }

  function openDuplicateTierModal() {
    if (editing == null) return;
    setDuplicateTierOpen(true);
    duplicateTierForm.setFieldsValue({
      id: suggestedDuplicateTierId(editing.id, data),
    });
  }

  async function createTierFromModal(): Promise<void> {
    try {
      const values = await createTierForm.validateFields();
      const completed = await create_tier_from_template({
        id: values.id,
        label: values.label,
        template: values.template,
      });
      if (!completed) return;
      setCreateTierOpen(false);
      createTierForm.resetFields();
    } catch (err) {
      if (err?.errorFields != null) return;
      const message = err?.message ?? String(err);
      set_error(message);
      if (message.includes("already exists")) {
        createTierForm.setFields([{ name: "id", errors: [message] }]);
      }
    }
  }

  function openCreateTierModal() {
    setCreateTierOpen(true);
    createTierForm.setFieldsValue({
      template: "standard",
      id: "",
      label: "",
    });
  }

  function exportMembershipTiers() {
    const payload = membershipTierExportPayload(Object.values(data));
    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: "application/json",
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `cocalc-membership-tiers-${dayjs().format(
      "YYYY-MM-DD-HHmmss",
    )}.json`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }

  function buildImportCandidates(
    tiers: AdminMembershipTierPayload[],
  ): MembershipTierImportCandidate[] {
    const byLabel = new Map<string, Tier>();
    const duplicateLabels = new Set<string>();
    for (const tier of Object.values(data)) {
      const label = tier.label?.trim();
      if (!label) continue;
      if (byLabel.has(label)) {
        duplicateLabels.add(label);
      } else {
        byLabel.set(label, tier);
      }
    }
    for (const label of duplicateLabels) {
      byLabel.delete(label);
    }

    const candidates = tiers.map((tier, index) => {
      const sourceLabel = tier.label?.trim();
      const labelMatch = sourceLabel ? byLabel.get(sourceLabel) : undefined;
      const idMatch = data[tier.id];
      const target = labelMatch ?? idMatch;
      const match =
        labelMatch != null ? "label" : idMatch != null ? "id" : "new";
      const targetId = target?.id ?? tier.id;
      const payload = buildMembershipTierPayload(
        tierToFormValues({
          ...tier,
          id: targetId,
          label: sourceLabel || tier.id,
        } as Partial<Tier> & { id: string }),
      );
      return {
        key: `${index}:${tier.id}`,
        sourceId: tier.id,
        sourceLabel: sourceLabel || undefined,
        targetId,
        targetLabel: target?.label,
        match,
        payload,
      } satisfies MembershipTierImportCandidate;
    });

    const targetCounts = candidates.reduce<Record<string, number>>(
      (counts, candidate) => {
        counts[candidate.targetId] = (counts[candidate.targetId] ?? 0) + 1;
        return counts;
      },
      {},
    );
    return candidates.map((candidate) => ({
      ...candidate,
      disabledReason:
        targetCounts[candidate.targetId] > 1
          ? `Another imported tier also maps to "${candidate.targetId}".`
          : undefined,
    }));
  }

  async function handleImportFileSelected(
    event: React.ChangeEvent<HTMLInputElement>,
  ) {
    const file = event.currentTarget.files?.[0];
    event.target.value = "";
    if (file == null) return;
    try {
      const parsed = JSON.parse(await file.text());
      const tiers = parseMembershipTierImportJson(parsed);
      const candidates = buildImportCandidates(tiers);
      setImportCandidates(candidates);
      setImportSelectedKeys(
        candidates
          .filter((candidate) => candidate.disabledReason == null)
          .map((candidate) => candidate.key),
      );
      setImportError("");
      setImportModalOpen(true);
    } catch (err) {
      setImportError(err.message ?? String(err));
      setImportCandidates([]);
      setImportSelectedKeys([]);
      setImportModalOpen(true);
    }
  }

  async function importSelectedMembershipTiers() {
    const selected = importCandidates.filter((candidate) =>
      importSelectedKeys.includes(candidate.key),
    );
    if (selected.length === 0) {
      setImportError("Select at least one tier to import.");
      return;
    }
    setImporting(true);
    try {
      const completed = await import_tiers(
        selected.map((candidate) => candidate.payload),
      );
      if (!completed) return;
      setImportModalOpen(false);
      setImportCandidates([]);
      setImportSelectedKeys([]);
      setImportError("");
    } catch (err) {
      setImportError(err.message ?? String(err));
    } finally {
      setImporting(false);
    }
  }

  function render_create_tier_modal() {
    return (
      <Modal
        title="Create Membership Tier"
        open={createTierOpen}
        okText="Create tier"
        confirmLoading={saving}
        onOk={() => createTierFromModal()}
        onCancel={() => {
          setCreateTierOpen(false);
          createTierForm.resetFields();
        }}
        destroyOnHidden
      >
        <Paragraph type="secondary">
          Choose a starting template once, then create the tier. Template
          presets are not shown in the editor for existing tiers.
        </Paragraph>
        <Form
          layout="vertical"
          form={createTierForm}
          initialValues={{ template: "standard" }}
        >
          <Form.Item
            name="template"
            label="Starting template"
            rules={[{ required: true }]}
          >
            <Select
              options={TEMPLATE_KEYS.map((key) => ({
                value: key,
                label: TIER_TEMPLATES[key].label,
              }))}
            />
          </Form.Item>
          <Form.Item
            name="id"
            label="Tier ID"
            extra="Stable machine identifier, e.g. standard or pro."
            rules={[
              { required: true, message: "Enter a tier ID." },
              {
                pattern: /^[a-z0-9][a-z0-9_-]*$/,
                message:
                  "Use lowercase letters, numbers, underscores, or hyphens.",
              },
              {
                validator: async (_, value) => {
                  const id =
                    typeof value === "string" ? value.trim() : String(value);
                  if (!id || data[id] == null) return;
                  throw Error(`membership tier "${id}" already exists`);
                },
              },
            ]}
          >
            <Input autoFocus />
          </Form.Item>
          <Form.Item
            name="label"
            label="Display name"
            rules={[{ required: true, message: "Enter a display name." }]}
          >
            <Input />
          </Form.Item>
        </Form>
      </Modal>
    );
  }

  function render_duplicate_tier_modal() {
    return (
      <Modal
        title={`Duplicate Membership Tier${editing?.id ? `: ${editing.id}` : ""}`}
        open={duplicateTierOpen}
        okText="Duplicate tier"
        confirmLoading={saving}
        onOk={() => duplicateTierFromModal()}
        onCancel={() => {
          setDuplicateTierOpen(false);
          duplicateTierForm.resetFields();
        }}
        destroyOnHidden
      >
        <Paragraph type="secondary">
          Create a draft copy of this tier with a new internal ID. The duplicate
          is disabled and hidden from personal, team, and course purchase flows
          until you explicitly enable it.
        </Paragraph>
        <Form layout="vertical" form={duplicateTierForm}>
          <Form.Item
            name="id"
            label="New tier ID"
            extra="Stable machine identifier, e.g. student-one-month."
            rules={[
              { required: true, message: "Enter a tier ID." },
              {
                pattern: /^[a-z0-9][a-z0-9_-]*$/,
                message:
                  "Use lowercase letters, numbers, underscores, or hyphens.",
              },
              {
                validator: async (_, value) => {
                  const id =
                    typeof value === "string" ? value.trim() : String(value);
                  if (!id || data[id] == null) return;
                  throw Error(`membership tier "${id}" already exists`);
                },
              },
            ]}
          >
            <Input autoFocus />
          </Form.Item>
        </Form>
      </Modal>
    );
  }

  function render_import_tiers_modal() {
    return (
      <Modal
        title="Import Membership Tiers"
        open={importModalOpen}
        okText={`Import ${importSelectedKeys.length} tier(s)`}
        okButtonProps={{
          disabled:
            importCandidates.length === 0 || importSelectedKeys.length === 0,
        }}
        confirmLoading={importing || saving}
        onOk={() => importSelectedMembershipTiers()}
        onCancel={() => {
          setImportModalOpen(false);
          setImportError("");
        }}
        width={900}
      >
        <Paragraph type="secondary">
          Review the tiers in this JSON file before importing. Exact display
          label matches overwrite the existing tier with that label; otherwise
          exact tier ID matches overwrite by ID; otherwise a new tier is
          created.
        </Paragraph>
        {importError && (
          <Alert
            style={{ marginBottom: "12px" }}
            type="error"
            showIcon
            title={importError}
          />
        )}
        <Table<MembershipTierImportCandidate>
          size="small"
          rowKey="key"
          dataSource={importCandidates}
          pagination={false}
          rowSelection={{
            selectedRowKeys: importSelectedKeys,
            onChange: setImportSelectedKeys,
            getCheckboxProps: (candidate) => ({
              disabled: candidate.disabledReason != null,
            }),
          }}
        >
          <Table.Column<MembershipTierImportCandidate>
            title="Import ID"
            dataIndex="sourceId"
          />
          <Table.Column<MembershipTierImportCandidate>
            title="Name"
            dataIndex="sourceLabel"
            render={(label, candidate) => label || candidate.sourceId}
          />
          <Table.Column<MembershipTierImportCandidate>
            title="Import action"
            render={(_, candidate) => {
              if (candidate.disabledReason) {
                return <Text type="danger">{candidate.disabledReason}</Text>;
              }
              if (candidate.match === "label") {
                return (
                  <Text>
                    Overwrite tier <Text code>{candidate.targetId}</Text> by
                    matching label.
                  </Text>
                );
              }
              if (candidate.match === "id") {
                return (
                  <Text>
                    Overwrite tier <Text code>{candidate.targetId}</Text> by
                    matching ID.
                  </Text>
                );
              }
              return (
                <Text>
                  Create new tier <Text code>{candidate.targetId}</Text>.
                </Text>
              );
            }}
          />
        </Table>
      </Modal>
    );
  }

  function render_buttons() {
    return (
      <Flex justify="space-between">
        <Space>
          <Button type="primary" onClick={() => openCreateTierModal()}>
            <Icon name="plus" /> Add
          </Button>
          <Button onClick={exportMembershipTiers}>
            <Icon name="download" /> Export JSON
          </Button>
          <Button onClick={() => importFileInputRef.current?.click()}>
            <Icon name="upload" /> Import JSON
          </Button>
          <input
            ref={importFileInputRef}
            type="file"
            accept="application/json,.json"
            style={{ display: "none" }}
            onChange={handleImportFileSelected}
          />
        </Space>
        <Button onClick={() => load()}>
          <Icon name="refresh" /> Refresh
        </Button>
      </Flex>
    );
  }

  function render_view() {
    const table_data = sortBy(
      Object.values(data).map((v) => {
        v.key = v.id;
        return v;
      }),
      [(tier) => -prioritySortValue(tier), "id"],
    );
    const failedBays = overview?.bays.filter((bay) => !bay.ok) ?? [];
    const okBayCount = overview?.bays.length
      ? overview.bays.length - failedBays.length
      : 0;
    return (
      <Space vertical style={{ width: "100%" }}>
        {render_buttons()}
        {failedBays.length > 0 && (
          <Alert
            type="warning"
            showIcon
            title="Partial cluster counts"
            description={
              <>
                Membership tier counts include {okBayCount} of{" "}
                {overview?.bays.length ?? 0} bays. Missing bays:{" "}
                <Text code>
                  {failedBays.map((bay) => bay.bay_id).join(", ")}
                </Text>
              </>
            }
          />
        )}
        {total_active_account_count != null && (
          <Text type="secondary">
            Total active accounts: {total_active_account_count.toLocaleString()}
          </Text>
        )}
        <Table<Tier>
          size={"small"}
          dataSource={table_data}
          loading={loading}
          pagination={{
            position: ["bottomRight"],
            defaultPageSize: 10,
            showSizeChanger: true,
          }}
          rowClassName={(row) =>
            row.id === last_saved?.id ? "cocalc-highlight-saved-token" : ""
          }
        >
          <Table.Column<Tier>
            title="Priority"
            dataIndex="priority"
            align="center"
            defaultSortOrder={"descend"}
            sorter={(a, b) => prioritySortValue(a) - prioritySortValue(b)}
          />
          <Table.Column<Tier>
            title="ID"
            dataIndex="id"
            align="center"
            sorter={(a, b) => a.id.localeCompare(b.id)}
          />
          <Table.Column<Tier> title="Label" dataIndex="label" align="center" />
          <Table.Column<Tier>
            title={compactColumnTitle(
              "On",
              "Enabled tiers can be selected for new purchases, assignments, team licenses, course memberships, and site-license pools.",
            )}
            dataIndex="disabled"
            align="center"
            render={(_text, tier) => visibilityCell(!tier.disabled)}
          />
          <Table.ColumnGroup<Tier>
            title="Personal"
            onHeaderCell={groupLeftBoundaryCell}
          >
            <Table.Column<Tier>
              title={compactColumnTitle(
                "On",
                "Show in public pricing and purchase UI",
              )}
              dataIndex="store_visible"
              align="center"
              onHeaderCell={groupLeftBoundaryCell}
              onCell={groupLeftBoundaryCell}
              render={visibilityCell}
            />
            <Table.Column<Tier>
              title="Monthly"
              dataIndex="price_monthly"
              align="center"
              render={tableCurrency}
            />
            <Table.Column<Tier>
              title="Yearly"
              dataIndex="price_yearly"
              align="center"
              render={tableCurrency}
            />
            <Table.Column<Tier>
              title={compactColumnTitle(
                "Trial",
                "Free trial days for personal membership purchases",
              )}
              dataIndex="trial_days"
              align="center"
              render={(val) => (val != null && val > 0 ? val : "")}
            />
            <Table.Column<Tier>
              title={compactColumnTitle(
                "Accts",
                "Distinct accounts with personal membership subscriptions using this tier",
              )}
              dataIndex="subscribed_account_count"
              align="center"
              render={(val) => val ?? 0}
            />
          </Table.ColumnGroup>
          <Table.ColumnGroup<Tier>
            title="Team"
            onHeaderCell={groupLeftBoundaryCell}
          >
            <Table.Column<Tier>
              title={compactColumnTitle("On", "Available for team licenses")}
              dataIndex="team_visible"
              align="center"
              onHeaderCell={groupLeftBoundaryCell}
              onCell={groupLeftBoundaryCell}
              render={visibilityCell}
            />
            <Table.Column<Tier>
              title={compactColumnTitle(
                "Seats",
                "Active purchased team-license seats using this tier",
              )}
              dataIndex="team_seat_count"
              align="center"
              render={(val) => val ?? 0}
            />
            <Table.Column<Tier>
              title={compactColumnTitle(
                "Accts",
                "Distinct accounts assigned active team-license seats using this tier",
              )}
              dataIndex="team_account_count"
              align="center"
              render={(val) => val ?? 0}
            />
          </Table.ColumnGroup>
          <Table.ColumnGroup<Tier>
            title="Course"
            onHeaderCell={groupLeftBoundaryCell}
          >
            <Table.Column<Tier>
              title={compactColumnTitle(
                "On",
                "Available for course student memberships",
              )}
              dataIndex="course_store_visible"
              align="center"
              onHeaderCell={groupLeftBoundaryCell}
              onCell={groupLeftBoundaryCell}
              render={visibilityCell}
            />
            <Table.Column<Tier>
              title="Price"
              dataIndex="course_price"
              align="center"
              render={tableCurrency}
            />
            <Table.Column<Tier>
              title="Days"
              dataIndex="course_duration_days"
              align="center"
              render={(val) => (val != null ? val : "")}
            />
            <Table.Column<Tier>
              title={compactColumnTitle(
                "Grace",
                "Full-access days after the course start date before student payment is required",
              )}
              dataIndex="course_grace_days"
              align="center"
              render={(val) => (val != null ? val : "")}
            />
            <Table.Column<Tier>
              title={compactColumnTitle(
                "Domains",
                "Allowed instructor email domains for course student memberships",
              )}
              dataIndex="course_allowed_domains"
              align="center"
              render={(domains) =>
                Array.isArray(domains) && domains.length > 0 ? (
                  <Space wrap size={[4, 4]}>
                    {domains.map((domain) => (
                      <Tag key={domain}>{domain}</Tag>
                    ))}
                  </Space>
                ) : (
                  ""
                )
              }
            />
            <Table.Column<Tier>
              title={compactColumnTitle(
                "Accts",
                "Distinct accounts assigned active course membership seats using this tier",
              )}
              dataIndex="course_account_count"
              align="center"
              render={(val) => val ?? 0}
            />
          </Table.ColumnGroup>
          <Table.ColumnGroup<Tier>
            title="Sites"
            onHeaderCell={groupBothBoundaryCell}
          >
            <Table.Column<Tier>
              title={compactColumnTitle(
                "#",
                "Active site licenses with pools using this tier",
              )}
              dataIndex="site_license_count"
              align="center"
              onHeaderCell={groupLeftBoundaryCell}
              onCell={groupLeftBoundaryCell}
              render={(val) => val ?? 0}
            />
            <Table.Column<Tier>
              title={compactColumnTitle(
                "Accts",
                "Distinct accounts with active claimed site-license seats using this tier",
              )}
              dataIndex="site_account_count"
              align="center"
              onHeaderCell={groupRightBoundaryCell}
              onCell={groupRightBoundaryCell}
              render={(val) => val ?? 0}
            />
          </Table.ColumnGroup>
          <Table.Column<Tier>
            title={compactColumnTitle(
              "Admin assign",
              "Active admin-managed memberships using this tier, including site admins on the Admin tier",
            )}
            dataIndex="admin_assigned_count"
            align="center"
            render={(val) => val ?? 0}
          />
          <Table.Column<Tier>
            title={compactColumnTitle(
              "Total Accts",
              "Distinct accounts using this tier through subscriptions, packages, or admin assignment",
            )}
            dataIndex="total_account_count"
            align="center"
            render={(val) => val ?? 0}
          />
          <Table.Column<Tier>
            title="Updated"
            dataIndex="updated"
            align="center"
            render={(v) => (v != null ? <TimeAgo date={v} /> : "")}
          />
          <Table.Column<Tier>
            title={compactColumnTitle(
              "History",
              "Number of saved change-history entries for this tier",
            )}
            dataIndex="history"
            align="center"
            render={(val) => (Array.isArray(val) ? val.length : 0)}
          />
          <Table.Column<Tier>
            title="Actions"
            dataIndex="actions"
            align="center"
            render={(_text, tier) => {
              return (
                <Space size="small">
                  <Tooltip title="Edit tier">
                    <span>
                      <Icon name="pencil" onClick={() => set_editing(tier)} />
                    </span>
                  </Tooltip>
                  {tier.has_usage_history === false ? (
                    <Popconfirm
                      title="Sure to delete?"
                      onConfirm={() => delete_tier(tier.key)}
                    >
                      <Tooltip title="Delete never-used tier">
                        <span>
                          <Icon name="trash" />
                        </span>
                      </Tooltip>
                    </Popconfirm>
                  ) : null}
                </Space>
              );
            }}
          />
        </Table>
      </Space>
    );
  }

  return (
    <>
      <Space vertical style={{ width: "100%" }}>
        {error && <ErrorDisplay error={error} onClose={() => set_error("")} />}
        {editing != null ? render_edit() : render_view()}
      </Space>
      <FreshAuthModal {...freshAuthModalProps} />
      {render_create_tier_modal()}
      {render_duplicate_tier_modal()}
      {render_import_tiers_modal()}
    </>
  );
}
