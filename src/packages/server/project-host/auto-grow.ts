/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import getLogger from "@cocalc/backend/logger";
import getPool from "@cocalc/database/pool";
import { getServerSettings } from "@cocalc/database/settings/server-settings";
import type {
  HostMachine,
  HostMetricsHistory,
  HostMetricsHistoryPoint,
} from "@cocalc/conat/hub/api/hosts";
import { normalizeProviderId } from "@cocalc/cloud";
import { loadProjectHostMetricsHistory } from "@cocalc/database/postgres/project-host-metrics";
import { logCloudVmEvent } from "@cocalc/server/cloud";
import {
  getProviderContext,
  getProviderPrefix,
} from "@cocalc/server/cloud/provider-context";
import { getServerProvider, gcpSafeName } from "@cocalc/server/cloud/providers";
import {
  MAX_SHARED_SCRATCH_AUTO_GROW_STEP_GB,
  MAX_SHARED_SCRATCH_DISK_GB,
} from "@cocalc/server/project-host/shared-scratch-limits";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import {
  applyDedicatedHostFundingModeOverride,
  getDedicatedHostPolicySnapshotForAccount,
  isBillableDedicatedHostCloud,
  selectDedicatedHostFundingLane,
} from "@cocalc/server/project-host/admission";
import {
  estimateDedicatedHostRate,
  reconcileDedicatedHostPurchaseSessionForAccount,
} from "@cocalc/server/project-host/spend";
import { evaluateDedicatedHostBillingEnforcement } from "@cocalc/server/project-host/spend-enforcement";
import type { DedicatedHostPricingSnapshot } from "@cocalc/util/db-schema/purchases";
import type { MoneyValue } from "@cocalc/util/money";
import { getRoutedHostControlClient } from "./client";
import {
  hostLifecycleFenced,
  withTrackedHostWork,
} from "@cocalc/server/hosts/maintenance";

const log = getLogger("server:project-host:auto-grow");
const GIB = 1024 ** 3;
const DEFAULT_MAX_DISK_GB = Math.max(
  50,
  Math.floor(Number(process.env.COCALC_HOST_AUTO_GROW_MAX_DISK_GB ?? 500)),
);
const DEFAULT_GROWTH_STEP_GB = Math.max(
  10,
  Math.floor(Number(process.env.COCALC_HOST_AUTO_GROW_STEP_GB ?? 50)),
);
const DEFAULT_MIN_GROW_INTERVAL_MINUTES = Math.max(
  1,
  Math.floor(
    Number(process.env.COCALC_HOST_AUTO_GROW_MIN_INTERVAL_MINUTES ?? 60),
  ),
);
const DEFAULT_SHARED_SCRATCH_MAX_DISK_GB = Math.max(
  10,
  Math.floor(
    Number(
      process.env.COCALC_HOST_SHARED_SCRATCH_AUTO_GROW_MAX_DISK_GB ??
        DEFAULT_MAX_DISK_GB,
    ),
  ),
);
const DEFAULT_SHARED_SCRATCH_GROWTH_STEP_GB = Math.max(
  1,
  Math.floor(
    Number(
      process.env.COCALC_HOST_SHARED_SCRATCH_AUTO_GROW_STEP_GB ??
        DEFAULT_GROWTH_STEP_GB,
    ),
  ),
);
const BACKGROUND_WARNING_AVAILABLE_BYTES = 25 * GIB;
const BACKGROUND_CRITICAL_AVAILABLE_BYTES = 10 * GIB;
const BACKGROUND_WARNING_USED_PERCENT = 85;
const BACKGROUND_CRITICAL_USED_PERCENT = 93;
const BACKGROUND_WARNING_HOURS_TO_EXHAUSTION = 24;
const BACKGROUND_CRITICAL_HOURS_TO_EXHAUSTION = 6;
const BACKGROUND_MIN_RECENT_SAMPLES = Math.max(
  2,
  Math.floor(
    Number(process.env.COCALC_HOST_AUTO_GROW_BACKGROUND_MIN_SAMPLES ?? 3),
  ),
);
const ENABLED_PROVIDERS = new Set(
  `${process.env.COCALC_HOST_AUTO_GROW_PROVIDERS ?? "gcp"}`
    .split(",")
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean),
);
const GREW_RECENTLY = "minimum grow interval has not elapsed";
const autoGrowInFlight = new Map<string, Promise<AutoGrowResult>>();

type HostRow = {
  id: string;
  name?: string;
  region?: string;
  status?: string;
  metadata?: Record<string, any>;
  maintenance?: Record<string, any> | null;
};

// Auto-grow writes back the whole metadata object it read before resizing.
// Skip the write if a relocation took the host or moved it meanwhile.
const AUTO_GROW_WRITE_GUARD = `
       AND COALESCE(maintenance->>'state', '') NOT IN ('preparing','in_progress','failed')
       AND metadata->'machine'->>'zone' IS NOT DISTINCT FROM ($2::jsonb)->'machine'->>'zone'
       AND metadata->'machine'->>'machine_type' IS NOT DISTINCT FROM ($2::jsonb)->'machine'->>'machine_type'`;

type AutoGrowConfig = {
  enabled: boolean;
  max_disk_gb: number;
  growth_step_gb: number;
  min_grow_interval_minutes: number;
};

export type AutoGrowResult = {
  grown: boolean;
  next_disk_gb?: number;
  reason?: string;
  // The host's disk can't grow until somebody does something about it.
  stuck?: { disk_gb?: number; max_disk_gb: number; last_grow_at?: string };
};

// What a resize will do, or why there is none.
type DiskGrowPlan = {
  currentDisk: number | undefined;
  nextDisk: number;
  runtime: any;
  providerId: "gcp";
};
type SharedScratchGrowPlan = {
  currentDisk: number | undefined;
  nextDisk: number;
  runtime: any;
  providerId: NonNullable<ReturnType<typeof normalizeProviderId>>;
  billableSession: BillableAutoGrowSession | undefined;
};
type GrowRefusal = { refused: string };

type BackgroundAutoGrowDecision = {
  recommended: boolean;
  reason?: string;
};

type BillableAutoGrowSession =
  | {
      funding_mode: "account-prepaid";
      funding_lane: "prepaid";
      hourly_cost_usd: MoneyValue;
      pricing_snapshot: DedicatedHostPricingSnapshot;
    }
  | {
      funding_mode: "account-postpaid";
      funding_lane: "credit";
      hourly_cost_usd: MoneyValue;
      pricing_snapshot: DedicatedHostPricingSnapshot;
    }
  | {
      funding_mode: "site-funded";
    };

const pool = () => getPool();

function parseBooleanLike(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  return undefined;
}

function parsePositiveInt(value: unknown): number | undefined {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
  return Math.floor(parsed);
}

function reservationErrorText(err: unknown): string {
  if (typeof err === "string") return err;
  if (err instanceof Error) return err.message;
  return `${err ?? ""}`;
}

function diskAvailableForPressure(
  point: HostMetricsHistoryPoint,
): number | undefined {
  const deviceAvailable =
    point.disk_device_total_bytes != null &&
    point.disk_device_used_bytes != null &&
    Number.isFinite(point.disk_device_total_bytes) &&
    Number.isFinite(point.disk_device_used_bytes) &&
    point.disk_device_total_bytes >= point.disk_device_used_bytes
      ? point.disk_device_total_bytes - point.disk_device_used_bytes
      : undefined;
  const candidates = [
    point.disk_available_for_admission_bytes,
    point.disk_available_conservative_bytes,
    deviceAvailable,
  ].filter((value): value is number => value != null && Number.isFinite(value));
  if (candidates.length === 0) return undefined;
  return Math.max(...candidates);
}

function pointAtOrAboveWarningPressure(
  point: HostMetricsHistoryPoint,
): boolean {
  const available = diskAvailableForPressure(point);
  return (
    (available != null && available <= BACKGROUND_WARNING_AVAILABLE_BYTES) ||
    (point.disk_used_percent != null &&
      point.disk_used_percent >= BACKGROUND_WARNING_USED_PERCENT)
  );
}

function pointAtOrAboveCriticalPressure(
  point: HostMetricsHistoryPoint,
): boolean {
  const available = diskAvailableForPressure(point);
  return (
    (available != null && available <= BACKGROUND_CRITICAL_AVAILABLE_BYTES) ||
    (point.disk_used_percent != null &&
      point.disk_used_percent >= BACKGROUND_CRITICAL_USED_PERCENT)
  );
}

function sharedScratchPointAtOrAboveWarningPressure(
  point: HostMetricsHistoryPoint,
): boolean {
  return (
    (point.shared_scratch_available_bytes != null &&
      point.shared_scratch_available_bytes <=
        BACKGROUND_WARNING_AVAILABLE_BYTES) ||
    (point.shared_scratch_used_percent != null &&
      point.shared_scratch_used_percent >= BACKGROUND_WARNING_USED_PERCENT)
  );
}

function sharedScratchPointAtOrAboveCriticalPressure(
  point: HostMetricsHistoryPoint,
): boolean {
  return (
    (point.shared_scratch_available_bytes != null &&
      point.shared_scratch_available_bytes <=
        BACKGROUND_CRITICAL_AVAILABLE_BYTES) ||
    (point.shared_scratch_used_percent != null &&
      point.shared_scratch_used_percent >= BACKGROUND_CRITICAL_USED_PERCENT)
  );
}

function shouldAutoGrowForBackgroundPressure(
  history?: HostMetricsHistory,
): BackgroundAutoGrowDecision {
  const derived = history?.derived;
  const points = history?.points ?? [];
  const current = points[points.length - 1];
  if (!derived || !current) {
    return {
      recommended: false,
      reason: "host metrics history is unavailable",
    };
  }
  const disk = derived.disk;
  const criticalHours =
    disk.hours_to_exhaustion != null &&
    disk.hours_to_exhaustion <= BACKGROUND_CRITICAL_HOURS_TO_EXHAUSTION;
  if (
    pointAtOrAboveCriticalPressure(current) ||
    disk.level === "critical" ||
    criticalHours
  ) {
    return {
      recommended: true,
      reason:
        disk.reason ??
        "disk pressure is already at a critical level for this host",
    };
  }
  const recent = points.slice(-BACKGROUND_MIN_RECENT_SAMPLES);
  const warningHours =
    disk.hours_to_exhaustion != null &&
    disk.hours_to_exhaustion <= BACKGROUND_WARNING_HOURS_TO_EXHAUSTION;
  if (
    recent.length < BACKGROUND_MIN_RECENT_SAMPLES ||
    !recent.every(pointAtOrAboveWarningPressure)
  ) {
    return {
      recommended: false,
      reason: "recent metrics do not show sustained low disk headroom",
    };
  }
  if (disk.level === "warning" || warningHours) {
    return {
      recommended: true,
      reason:
        disk.reason ?? "recent host metrics show sustained low disk headroom",
    };
  }
  return {
    recommended: false,
    reason: "disk pressure is not high enough to justify background auto-grow",
  };
}

function shouldAutoGrowForSharedScratchBackgroundPressure(
  history?: HostMetricsHistory,
): BackgroundAutoGrowDecision {
  const derived = history?.derived;
  const points = history?.points ?? [];
  const current = points[points.length - 1];
  if (!derived?.shared_scratch || !current?.shared_scratch_total_bytes) {
    return {
      recommended: false,
      reason: "shared scratch metrics history is unavailable",
    };
  }
  const scratch = derived.shared_scratch;
  const criticalHours =
    scratch.hours_to_exhaustion != null &&
    scratch.hours_to_exhaustion <= BACKGROUND_CRITICAL_HOURS_TO_EXHAUSTION;
  if (
    sharedScratchPointAtOrAboveCriticalPressure(current) ||
    scratch.level === "critical" ||
    criticalHours
  ) {
    return {
      recommended: true,
      reason:
        scratch.reason ??
        "shared scratch pressure is already at a critical level for this host",
    };
  }
  const recent = points.slice(-BACKGROUND_MIN_RECENT_SAMPLES);
  const warningHours =
    scratch.hours_to_exhaustion != null &&
    scratch.hours_to_exhaustion <= BACKGROUND_WARNING_HOURS_TO_EXHAUSTION;
  if (
    recent.length < BACKGROUND_MIN_RECENT_SAMPLES ||
    !recent.every(sharedScratchPointAtOrAboveWarningPressure)
  ) {
    return {
      recommended: false,
      reason:
        "recent metrics do not show sustained low shared scratch headroom",
    };
  }
  if (scratch.level === "warning" || warningHours) {
    return {
      recommended: true,
      reason:
        scratch.reason ??
        "recent host metrics show sustained low shared scratch headroom",
    };
  }
  return {
    recommended: false,
    reason:
      "shared scratch pressure is not high enough to justify background auto-grow",
  };
}

export function isStorageReservationDeniedError(err: unknown): boolean {
  return reservationErrorText(err)
    .toLowerCase()
    .includes("host storage reservation denied");
}

function resolveAutoGrowConfig(row: HostRow): AutoGrowConfig | undefined {
  const machine: HostMachine = row.metadata?.machine ?? {};
  const machineMeta = machine.metadata ?? {};
  const nested = machineMeta.auto_grow ?? {};
  const provider = normalizeProviderId(machine.cloud) ?? "";
  const envEnabled = parseBooleanLike(
    process.env.COCALC_HOST_AUTO_GROW_ENABLED,
  );
  const explicitEnabled =
    parseBooleanLike(nested.enabled) ??
    parseBooleanLike(machineMeta.auto_grow_enabled);
  const enabled =
    explicitEnabled ?? (envEnabled === true && ENABLED_PROVIDERS.has(provider));
  if (!enabled) return;
  return {
    enabled: true,
    max_disk_gb:
      parsePositiveInt(nested.max_disk_gb) ??
      parsePositiveInt(machineMeta.auto_grow_max_disk_gb) ??
      DEFAULT_MAX_DISK_GB,
    growth_step_gb:
      parsePositiveInt(nested.growth_step_gb) ??
      parsePositiveInt(machineMeta.auto_grow_growth_step_gb) ??
      DEFAULT_GROWTH_STEP_GB,
    min_grow_interval_minutes:
      parsePositiveInt(nested.min_grow_interval_minutes) ??
      parsePositiveInt(machineMeta.auto_grow_min_grow_interval_minutes) ??
      DEFAULT_MIN_GROW_INTERVAL_MINUTES,
  };
}

function resolveSharedScratchAutoGrowConfig(
  row: HostRow,
): AutoGrowConfig | undefined {
  const machine: HostMachine = row.metadata?.machine ?? {};
  if (!(Number(machine.shared_disk_gb ?? 0) > 0)) return;
  const machineMeta = machine.metadata ?? {};
  const nested = machineMeta.shared_scratch_auto_grow ?? {};
  const explicitEnabled =
    parseBooleanLike(nested.enabled) ??
    parseBooleanLike(machineMeta.shared_scratch_auto_grow_enabled);
  if (!explicitEnabled) return;
  const configuredMaxDisk =
    parsePositiveInt(nested.max_disk_gb) ??
    parsePositiveInt(machineMeta.shared_scratch_auto_grow_max_disk_gb) ??
    DEFAULT_SHARED_SCRATCH_MAX_DISK_GB;
  const configuredGrowthStep =
    parsePositiveInt(nested.growth_step_gb) ??
    parsePositiveInt(machineMeta.shared_scratch_auto_grow_growth_step_gb) ??
    DEFAULT_SHARED_SCRATCH_GROWTH_STEP_GB;
  return {
    enabled: true,
    max_disk_gb: Math.min(configuredMaxDisk, MAX_SHARED_SCRATCH_DISK_GB),
    growth_step_gb: Math.min(
      configuredGrowthStep,
      MAX_SHARED_SCRATCH_AUTO_GROW_STEP_GB,
    ),
    min_grow_interval_minutes:
      parsePositiveInt(nested.min_grow_interval_minutes) ??
      parsePositiveInt(
        machineMeta.shared_scratch_auto_grow_min_grow_interval_minutes,
      ) ??
      DEFAULT_MIN_GROW_INTERVAL_MINUTES,
  };
}

function currentDiskGb(row: HostRow): number | undefined {
  const machine: HostMachine = row.metadata?.machine ?? {};
  const configured = parsePositiveInt(machine.disk_gb);
  if (configured != null) return configured;
  const observedBytes = Number(
    row.metadata?.metrics?.current?.disk_device_total_bytes,
  );
  if (!Number.isFinite(observedBytes) || observedBytes <= 0) return undefined;
  return Math.max(1, Math.ceil(observedBytes / GIB));
}

function currentSharedScratchDiskGb(row: HostRow): number | undefined {
  const machine: HostMachine = row.metadata?.machine ?? {};
  const configured = parsePositiveInt(machine.shared_disk_gb);
  if (configured != null) return configured;
  const observedBytes = Number(
    row.metadata?.metrics?.current?.shared_scratch_total_bytes,
  );
  if (!Number.isFinite(observedBytes) || observedBytes <= 0) return undefined;
  return Math.max(1, Math.ceil(observedBytes / GIB));
}

function nextDiskSizeGb(
  currentDiskGbValue: number | undefined,
  config: AutoGrowConfig,
): number | undefined {
  if (currentDiskGbValue == null || currentDiskGbValue <= 0) return undefined;
  if (currentDiskGbValue >= config.max_disk_gb) return undefined;
  return Math.min(
    config.max_disk_gb,
    currentDiskGbValue + Math.max(1, config.growth_step_gb),
  );
}

function normalizeSharedScratchDiskSizeGb(
  providerId: string | undefined,
  sizeGb: number,
): number {
  const size = Math.max(1, Math.floor(sizeGb));
  if (providerId === "nebius") {
    return Math.ceil(size / 93) * 93;
  }
  return size;
}

function currentBillingFundingMode(
  metadata: any,
): "account-prepaid" | "account-postpaid" | "site-funded" | undefined {
  const value = `${metadata?.billing?.funding_mode ?? ""}`.trim().toLowerCase();
  if (
    value === "account-prepaid" ||
    value === "account-postpaid" ||
    value === "site-funded"
  ) {
    return value;
  }
  return undefined;
}

async function resolveBillableSharedScratchAutoGrowSession({
  row,
  nextDisk,
}: {
  row: HostRow;
  nextDisk: number;
}): Promise<BillableAutoGrowSession | undefined> {
  const metadata = row.metadata ?? {};
  const machine: HostMachine = metadata.machine ?? {};
  const provider = normalizeProviderId(machine.cloud);
  if (!isBillableDedicatedHostCloud(provider)) return;
  const account_id = `${metadata.owner ?? ""}`.trim();
  if (!account_id) {
    throw new Error("billable shared scratch auto-grow requires a host owner");
  }
  const rate = await estimateDedicatedHostRate({
    provider,
    region: row.region,
    zone: machine.zone,
    machine_type: machine.machine_type ?? metadata.size,
    provider_platform: machine.metadata?.platform,
    disk_gb: machine.disk_gb,
    disk_type: machine.disk_type,
    shared_disk_gb: nextDisk,
    shared_disk_type: machine.shared_disk_type,
    storage_mode: machine.storage_mode,
    gpu_type: machine.gpu_type,
    gpu_count: machine.gpu_count,
    pricing_model: metadata.pricing_model ?? "on_demand",
    billing_state: "running",
  });
  if (!rate) {
    throw Object.assign(
      new Error(
        `unable to determine shared scratch auto-grow hourly rate for provider '${provider}'`,
      ),
      { code: "host_pricing_unavailable" },
    );
  }
  const snapshot = applyDedicatedHostFundingModeOverride(
    await getDedicatedHostPolicySnapshotForAccount({
      account_id,
      funding_mode_override: currentBillingFundingMode(metadata),
    }),
    currentBillingFundingMode(metadata),
  );
  if (snapshot.funding_mode === "site-funded") {
    return { funding_mode: "site-funded" };
  }
  const fundingLane = selectDedicatedHostFundingLane(snapshot);
  if (!fundingLane) {
    throw new Error(
      `dedicated-host funding is not currently available for account ${account_id}`,
    );
  }
  const enforcement = evaluateDedicatedHostBillingEnforcement({
    snapshot,
    funding_lane: fundingLane,
    hourly_cost_usd: rate.hourly_cost_usd,
    lane_allowed: true,
  });
  if (enforcement.action === "request_drain") {
    throw Object.assign(
      new Error(
        `dedicated-host funding runway is too low for shared scratch auto-grow: ${enforcement.reason}`,
      ),
      {
        code: "dedicated_host_billing_runway_too_low",
        details: enforcement,
      },
    );
  }
  if (snapshot.funding_mode === "account-prepaid") {
    if (fundingLane !== "prepaid") {
      throw new Error(
        `unexpected dedicated-host funding lane '${fundingLane}' for prepaid mode`,
      );
    }
    return {
      funding_mode: "account-prepaid",
      funding_lane: fundingLane,
      hourly_cost_usd: rate.hourly_cost_usd,
      pricing_snapshot: rate.pricing_snapshot,
    };
  }
  if (fundingLane !== "credit") {
    throw new Error(
      `unexpected dedicated-host funding lane '${fundingLane}' for postpaid mode`,
    );
  }
  return {
    funding_mode: "account-postpaid",
    funding_lane: fundingLane,
    hourly_cost_usd: rate.hourly_cost_usd,
    pricing_snapshot: rate.pricing_snapshot,
  };
}

function billingMetadataForAutoGrowSession(
  session: BillableAutoGrowSession | undefined,
  previousBilling: any,
) {
  if (!session) return previousBilling;
  const started_at = previousBilling?.started_at ?? previousBilling?.updated_at;
  if (session.funding_mode === "site-funded") {
    return {
      funding_mode: "site-funded" as const,
      ...(started_at ? { started_at } : {}),
    };
  }
  return {
    funding_mode: session.funding_mode,
    funding_lane: session.funding_lane,
    hourly_cost_usd: session.hourly_cost_usd,
    pricing_snapshot: session.pricing_snapshot,
    ...(started_at ? { started_at } : {}),
  };
}

function canAutoGrowNow(
  row: HostRow,
  config: AutoGrowConfig,
): string | undefined {
  const machine: HostMachine = row.metadata?.machine ?? {};
  const providerId = normalizeProviderId(machine.cloud);
  if (providerId !== "gcp") {
    return "provider is not enabled for guarded auto-grow";
  }
  const provider = getServerProvider(providerId);
  if (!provider?.entry.capabilities.supportsDiskResize) {
    return "provider does not support disk resize";
  }
  if (provider.entry.capabilities.diskResizeRequiresStop) {
    return "provider requires stop for disk resize";
  }
  if (machine.storage_mode === "ephemeral") {
    return "host uses ephemeral storage";
  }
  const lastGrowAt = row.metadata?.machine?.metadata?.auto_grow?.last_grow_at;
  const lastGrowMs = Number.isFinite(Date.parse(lastGrowAt ?? ""))
    ? Date.parse(lastGrowAt)
    : undefined;
  if (
    lastGrowMs != null &&
    Date.now() - lastGrowMs < config.min_grow_interval_minutes * 60 * 1000
  ) {
    return GREW_RECENTLY;
  }
  return undefined;
}

function canAutoGrowSharedScratchNow(
  row: HostRow,
  config: AutoGrowConfig,
): string | undefined {
  const machine: HostMachine = row.metadata?.machine ?? {};
  if (!(Number(machine.shared_disk_gb ?? 0) > 0)) {
    return "shared scratch disk is not configured";
  }
  const providerId = normalizeProviderId(machine.cloud);
  if (!providerId) {
    return "host provider is unknown";
  }
  const provider = getServerProvider(providerId);
  if (!provider?.entry.capabilities.sharedScratchDisk?.supported) {
    return "provider does not support shared scratch disks";
  }
  if (!provider.entry.capabilities.sharedScratchDisk.autoGrowable) {
    return "provider does not support online shared scratch auto-grow";
  }
  if (!provider.entry.provider.resizeSharedScratchDisk) {
    return "provider does not implement shared scratch disk resize";
  }
  const lastGrowAt =
    row.metadata?.machine?.metadata?.shared_scratch_auto_grow?.last_grow_at;
  const lastGrowMs = Number.isFinite(Date.parse(lastGrowAt ?? ""))
    ? Date.parse(lastGrowAt)
    : undefined;
  if (
    lastGrowMs != null &&
    Date.now() - lastGrowMs < config.min_grow_interval_minutes * 60 * 1000
  ) {
    return GREW_RECENTLY;
  }
  return undefined;
}

async function loadHostRow(host_id: string): Promise<HostRow | undefined> {
  const { rows } = await pool().query<HostRow>(
    `SELECT id, name, region, status, metadata, maintenance
     FROM project_hosts
     WHERE id=$1 AND deleted IS NULL`,
    [host_id],
  );
  return rows[0];
}

async function ensureRuntimeForResize(
  row: HostRow,
): Promise<{ runtime: any; providerId: "gcp" }> {
  const metadata = row.metadata ?? {};
  const machine: HostMachine = metadata.machine ?? {};
  const providerId = normalizeProviderId(machine.cloud);
  if (providerId !== "gcp") {
    throw new Error("provider is not eligible for guarded auto-grow");
  }
  let runtime = metadata.runtime ?? {};
  if (!runtime.instance_id) {
    const zone = runtime.zone ?? machine.zone ?? undefined;
    if (!zone) {
      throw new Error("host runtime does not include a resizeable zone");
    }
    const prefix = await getProviderPrefix(
      providerId,
      await getServerSettings(),
    );
    const provider = getServerProvider(providerId);
    const normalizeName = provider?.normalizeName ?? gcpSafeName;
    const baseName = row.id.replace(/[^a-z0-9-]/gi, "-").toLowerCase();
    runtime = {
      ...runtime,
      instance_id: normalizeName(prefix, baseName),
      zone,
    };
  }
  return { runtime, providerId };
}

// Changes nothing.
async function planDiskGrow(
  row: HostRow,
  config: AutoGrowConfig,
): Promise<DiskGrowPlan | GrowRefusal> {
  const currentDisk = currentDiskGb(row);
  const nextDisk = nextDiskSizeGb(currentDisk, config);
  if (nextDisk == null) {
    return {
      refused:
        currentDisk != null && currentDisk >= config.max_disk_gb
          ? "host is already at the configured auto-grow max disk size"
          : "host does not have a known current disk size",
    };
  }
  const blockedReason = canAutoGrowNow(row, config);
  if (blockedReason) return { refused: blockedReason };
  return { currentDisk, nextDisk, ...(await ensureRuntimeForResize(row)) };
}

// Disk resizes run as tracked host work: a relocation waits for one already
// running and refuses new ones. A host that can't grow is asked about again and
// again, so nothing is registered for it. The host can change before the work
// is registered, so it is read and asked again then.
async function performAutoGrow(
  row: HostRow,
  config: AutoGrowConfig,
  opts?: {
    trigger?: "reservation_failure" | "background_low_headroom";
    reason?: string;
  },
): Promise<AutoGrowResult> {
  const plan = await planDiskGrow(row, config);
  if ("refused" in plan) {
    return {
      grown: false,
      reason: plan.refused,
      ...(plan.refused === GREW_RECENTLY
        ? {}
        : {
            stuck: {
              disk_gb: currentDiskGb(row),
              max_disk_gb: config.max_disk_gb,
              last_grow_at:
                row.metadata?.machine?.metadata?.auto_grow?.last_grow_at,
            },
          }),
    };
  }
  return await withTrackedHostWork({
    host_id: row.id,
    kind: "host-auto-grow-disk",
    input: { trigger: opts?.trigger },
    refused: () => ({ grown: false, reason: "host is being relocated" }),
    run: async () => {
      const row1 = await loadHostRow(row.id);
      if (!row1) return { grown: false, reason: "host not found" };
      const config1 = resolveAutoGrowConfig(row1);
      if (!config1) {
        return {
          grown: false,
          reason: "guarded auto-grow is not enabled for this host",
        };
      }
      const plan1 = await planDiskGrow(row1, config1);
      if ("refused" in plan1) return { grown: false, reason: plan1.refused };
      return await performAutoGrowNow(row1, config1, plan1, opts);
    },
  });
}

async function performAutoGrowNow(
  row: HostRow,
  config: AutoGrowConfig,
  { currentDisk, nextDisk, runtime, providerId }: DiskGrowPlan,
  opts?: {
    trigger?: "reservation_failure" | "background_low_headroom";
    reason?: string;
  },
): Promise<AutoGrowResult> {
  const machine: HostMachine = row.metadata?.machine ?? {};
  const { entry, creds } = await getProviderContext(providerId, {
    region: row.region,
  });
  const observedDisk = await entry.provider.resizeDisk(
    runtime,
    nextDisk,
    creds,
  );
  const effectiveDisk =
    typeof observedDisk === "number" &&
    Number.isFinite(observedDisk) &&
    observedDisk > 0
      ? Math.floor(observedDisk)
      : nextDisk;

  let resizeWarning: string | undefined;
  const client = await getRoutedHostControlClient({
    host_id: row.id,
  });
  try {
    await client.growBtrfs({ disk_gb: effectiveDisk });
  } catch (err) {
    resizeWarning =
      "disk resized in cloud, but online filesystem resize failed; run sudo /usr/local/sbin/cocalc-runtime-storage grow-btrfs";
    log.warn("auto-grow growBtrfs failed", {
      host_id: row.id,
      nextDisk: effectiveDisk,
      err,
    });
  }

  const nowIso = new Date().toISOString();
  const nextMachineMeta = {
    ...(machine.metadata ?? {}),
    auto_grow: {
      ...((machine.metadata ?? {}).auto_grow ?? {}),
      enabled: true,
      max_disk_gb: Math.max(config.max_disk_gb, effectiveDisk),
      growth_step_gb: config.growth_step_gb,
      min_grow_interval_minutes: config.min_grow_interval_minutes,
      last_grow_at: nowIso,
      last_grow_from_disk_gb: currentDisk,
      last_grow_to_disk_gb: effectiveDisk,
    },
  };
  const nextMetadata = {
    ...(row.metadata ?? {}),
    machine: {
      ...machine,
      disk_gb: effectiveDisk,
      metadata: nextMachineMeta,
    },
    last_action: "auto_grow_disk",
    last_action_status: resizeWarning ? `warning: ${resizeWarning}` : "success",
    last_action_error: resizeWarning ?? null,
    last_action_at: nowIso,
  };
  await pool().query(
    `UPDATE project_hosts
     SET metadata=$2, updated=NOW()
     WHERE id=$1 AND deleted IS NULL${AUTO_GROW_WRITE_GUARD}`,
    [row.id, nextMetadata],
  );
  await logCloudVmEvent({
    vm_id: row.id,
    action: "resize",
    status: resizeWarning ? "warning" : "success",
    provider: providerId,
    spec: {
      auto_grow: true,
      trigger: opts?.trigger ?? "reservation_failure",
      reason: opts?.reason,
      from_disk_gb: currentDisk,
      to_disk_gb: effectiveDisk,
    },
  });

  return resizeWarning
    ? { grown: false, next_disk_gb: effectiveDisk, reason: resizeWarning }
    : { grown: true, next_disk_gb: effectiveDisk };
}

// Changes nothing. Throws if the growth can't be paid for.
async function planSharedScratchGrow(
  row: HostRow,
  config: AutoGrowConfig,
): Promise<SharedScratchGrowPlan | GrowRefusal> {
  const machine: HostMachine = row.metadata?.machine ?? {};
  const providerId = normalizeProviderId(machine.cloud);
  const currentDisk = currentSharedScratchDiskGb(row);
  const rawNextDisk = nextDiskSizeGb(currentDisk, config);
  const nextDisk =
    rawNextDisk == null
      ? undefined
      : normalizeSharedScratchDiskSizeGb(providerId, rawNextDisk);
  if (nextDisk == null) {
    return {
      refused:
        currentDisk != null && currentDisk >= config.max_disk_gb
          ? "shared scratch disk is already at the configured auto-grow max disk size"
          : "host does not have a known shared scratch disk size",
    };
  }
  if (nextDisk > config.max_disk_gb) {
    return {
      refused:
        "next shared scratch disk size would exceed the configured auto-grow max disk size",
    };
  }
  const blockedReason = canAutoGrowSharedScratchNow(row, config);
  if (blockedReason) return { refused: blockedReason };
  if (!providerId) return { refused: "host provider is unknown" };
  const runtime = row.metadata?.runtime ?? {};
  if (!runtime.instance_id) {
    return { refused: "host runtime does not include instance id" };
  }
  const billableSession = await resolveBillableSharedScratchAutoGrowSession({
    row,
    nextDisk,
  });
  return { currentDisk, nextDisk, runtime, providerId, billableSession };
}

// Asked before and after the work is registered: see performAutoGrow.
async function performSharedScratchAutoGrow(
  row: HostRow,
  config: AutoGrowConfig,
  opts?: {
    trigger?: "background_low_headroom";
    reason?: string;
  },
): Promise<AutoGrowResult> {
  const plan = await planSharedScratchGrow(row, config);
  if ("refused" in plan) return { grown: false, reason: plan.refused };
  return await withTrackedHostWork({
    host_id: row.id,
    kind: "host-auto-grow-scratch",
    input: { trigger: opts?.trigger },
    refused: () => ({ grown: false, reason: "host is being relocated" }),
    run: async () => {
      const row1 = await loadHostRow(row.id);
      if (!row1) return { grown: false, reason: "host not found" };
      const config1 = resolveSharedScratchAutoGrowConfig(row1);
      if (!config1) {
        return {
          grown: false,
          reason: "shared scratch auto-grow is not enabled for this host",
        };
      }
      const plan1 = await planSharedScratchGrow(row1, config1);
      if ("refused" in plan1) return { grown: false, reason: plan1.refused };
      return await performSharedScratchAutoGrowNow(row1, config1, plan1, opts);
    },
  });
}

async function performSharedScratchAutoGrowNow(
  row: HostRow,
  config: AutoGrowConfig,
  {
    currentDisk,
    nextDisk,
    runtime,
    providerId,
    billableSession,
  }: SharedScratchGrowPlan,
  opts?: {
    trigger?: "background_low_headroom";
    reason?: string;
  },
): Promise<AutoGrowResult> {
  const machine: HostMachine = row.metadata?.machine ?? {};
  const { entry, creds } = await getProviderContext(providerId, {
    region: row.region,
  });
  if (!entry.provider.resizeSharedScratchDisk) {
    return {
      grown: false,
      reason: "provider does not implement shared scratch disk resize",
    };
  }
  await entry.provider.resizeSharedScratchDisk(runtime, nextDisk, creds);

  let resizeWarning: string | undefined;
  const client = await getRoutedHostControlClient({
    host_id: row.id,
  });
  try {
    await client.growSharedScratch({ disk_gb: nextDisk });
  } catch (err) {
    resizeWarning =
      "shared scratch disk resized in cloud, but online filesystem resize did not complete; retry reconcile or restart the host if the provider has not exposed the new block size yet";
    log.warn("auto-grow growSharedScratch failed", {
      host_id: row.id,
      nextDisk,
      err,
    });
  }

  const nowIso = new Date().toISOString();
  const nextMachineMeta = {
    ...(machine.metadata ?? {}),
    shared_scratch_auto_grow: {
      ...((machine.metadata ?? {}).shared_scratch_auto_grow ?? {}),
      enabled: true,
      max_disk_gb: config.max_disk_gb,
      growth_step_gb: config.growth_step_gb,
      min_grow_interval_minutes: config.min_grow_interval_minutes,
      last_grow_at: nowIso,
      last_grow_from_disk_gb: currentDisk,
      last_grow_to_disk_gb: nextDisk,
    },
  };
  const nextMetadata = {
    ...(row.metadata ?? {}),
    machine: {
      ...machine,
      shared_disk_gb: nextDisk,
      metadata: nextMachineMeta,
    },
    billing: billingMetadataForAutoGrowSession(
      billableSession,
      row.metadata?.billing,
    ),
    last_action: "auto_grow_shared_scratch",
    last_action_status: resizeWarning ? `warning: ${resizeWarning}` : "success",
    last_action_error: resizeWarning ?? null,
    last_action_at: nowIso,
  };
  await pool().query(
    `UPDATE project_hosts
     SET metadata=$2, updated=NOW()
     WHERE id=$1 AND deleted IS NULL${AUTO_GROW_WRITE_GUARD}`,
    [row.id, nextMetadata],
  );
  if (
    billableSession &&
    billableSession.funding_mode !== "site-funded" &&
    providerId
  ) {
    await reconcileDedicatedHostPurchaseSessionForAccount({
      account_id: `${row.metadata?.owner ?? ""}`.trim(),
      host_id: row.id,
      resource_kind: "project-host",
      host_name: row.name,
      host_bay_id: getConfiguredBayId(),
      provider: providerId,
      region: row.region,
      billing_state: "running",
      machine_type: machine.machine_type ?? row.metadata?.size,
      pricing_model: row.metadata?.pricing_model ?? "on_demand",
      funding_lane: billableSession.funding_lane,
      hourly_cost_usd: billableSession.hourly_cost_usd,
      pricing_snapshot: billableSession.pricing_snapshot,
    });
  }
  await logCloudVmEvent({
    vm_id: row.id,
    action: "resize",
    status: resizeWarning ? "warning" : "success",
    provider: providerId,
    spec: {
      auto_grow: true,
      target: "shared_scratch",
      trigger: opts?.trigger ?? "background_low_headroom",
      reason: opts?.reason,
      from_disk_gb: currentDisk,
      to_disk_gb: nextDisk,
    },
  });

  return resizeWarning
    ? { grown: false, next_disk_gb: nextDisk, reason: resizeWarning }
    : { grown: true, next_disk_gb: nextDisk };
}

export async function maybeAutoGrowHostDiskForReservationFailure({
  host_id,
  err,
}: {
  host_id: string;
  err: unknown;
}): Promise<AutoGrowResult> {
  if (!isStorageReservationDeniedError(err)) {
    return {
      grown: false,
      reason: "error was not a storage reservation denial",
    };
  }
  const inflightKey = `disk:${host_id}`;
  const existing = autoGrowInFlight.get(inflightKey);
  if (existing) return await existing;
  const task = (async (): Promise<AutoGrowResult> => {
    const row = await loadHostRow(host_id);
    if (!row) return { grown: false, reason: "host not found" };
    if (hostLifecycleFenced(row.maintenance)) {
      return { grown: false, reason: "host is being relocated" };
    }
    const config = resolveAutoGrowConfig(row);
    if (!config) {
      return {
        grown: false,
        reason: "guarded auto-grow is not enabled for this host",
      };
    }
    log.info("attempting guarded host auto-grow", {
      host_id,
      reason: reservationErrorText(err),
      config,
    });
    try {
      return await performAutoGrow(row, config, {
        trigger: "reservation_failure",
        reason: reservationErrorText(err),
      });
    } catch (growErr) {
      log.warn("guarded host auto-grow failed", {
        host_id,
        err: growErr,
      });
      return { grown: false, reason: reservationErrorText(growErr) };
    }
  })();
  autoGrowInFlight.set(inflightKey, task);
  try {
    return await task;
  } finally {
    if (autoGrowInFlight.get(inflightKey) === task) {
      autoGrowInFlight.delete(inflightKey);
    }
  }
}

export async function maybeAutoGrowHostDiskForBackgroundPressure({
  host_id,
  history,
}: {
  host_id: string;
  history?: HostMetricsHistory;
}): Promise<AutoGrowResult> {
  const decision = shouldAutoGrowForBackgroundPressure(history);
  if (!decision.recommended) {
    return { grown: false, reason: decision.reason };
  }
  const inflightKey = `disk:${host_id}`;
  const existing = autoGrowInFlight.get(inflightKey);
  if (existing) return await existing;
  const task = (async (): Promise<AutoGrowResult> => {
    const row = await loadHostRow(host_id);
    if (!row) return { grown: false, reason: "host not found" };
    if (hostLifecycleFenced(row.maintenance)) {
      return { grown: false, reason: "host is being relocated" };
    }
    const config = resolveAutoGrowConfig(row);
    if (!config) {
      return {
        grown: false,
        reason: "guarded auto-grow is not enabled for this host",
      };
    }
    log.info("attempting background host auto-grow", {
      host_id,
      reason: decision.reason,
      config,
    });
    try {
      return await performAutoGrow(row, config, {
        trigger: "background_low_headroom",
        reason: decision.reason,
      });
    } catch (growErr) {
      log.warn("background host auto-grow failed", {
        host_id,
        err: growErr,
      });
      return { grown: false, reason: reservationErrorText(growErr) };
    }
  })();
  autoGrowInFlight.set(inflightKey, task);
  try {
    return await task;
  } finally {
    if (autoGrowInFlight.get(inflightKey) === task) {
      autoGrowInFlight.delete(inflightKey);
    }
  }
}

export async function maybeAutoGrowSharedScratchForBackgroundPressure({
  host_id,
  history,
}: {
  host_id: string;
  history?: HostMetricsHistory;
}): Promise<AutoGrowResult> {
  const decision = shouldAutoGrowForSharedScratchBackgroundPressure(history);
  if (!decision.recommended) {
    return { grown: false, reason: decision.reason };
  }
  const inflightKey = `shared-scratch:${host_id}`;
  const existing = autoGrowInFlight.get(inflightKey);
  if (existing) return await existing;
  const task = (async (): Promise<AutoGrowResult> => {
    const row = await loadHostRow(host_id);
    if (!row) return { grown: false, reason: "host not found" };
    if (hostLifecycleFenced(row.maintenance)) {
      return { grown: false, reason: "host is being relocated" };
    }
    const config = resolveSharedScratchAutoGrowConfig(row);
    if (!config) {
      return {
        grown: false,
        reason: "shared scratch auto-grow is not enabled for this host",
      };
    }
    log.info("attempting background shared scratch auto-grow", {
      host_id,
      reason: decision.reason,
      config,
    });
    try {
      return await performSharedScratchAutoGrow(row, config, {
        trigger: "background_low_headroom",
        reason: decision.reason,
      });
    } catch (growErr) {
      log.warn("background shared scratch auto-grow failed", {
        host_id,
        err: growErr,
      });
      return { grown: false, reason: reservationErrorText(growErr) };
    }
  })();
  autoGrowInFlight.set(inflightKey, task);
  try {
    return await task;
  } finally {
    if (autoGrowInFlight.get(inflightKey) === task) {
      autoGrowInFlight.delete(inflightKey);
    }
  }
}

export async function loadBackgroundAutoGrowHistory(
  host_ids: string[],
): Promise<Map<string, HostMetricsHistory>> {
  return await loadProjectHostMetricsHistory({
    host_ids,
    window_minutes: Math.max(5, BACKGROUND_MIN_RECENT_SAMPLES * 2),
    max_points: Math.max(10, BACKGROUND_MIN_RECENT_SAMPLES * 3),
  });
}

export const _test = {
  resolveAutoGrowConfig,
  nextDiskSizeGb,
  canAutoGrowNow,
  currentDiskGb,
  shouldAutoGrowForBackgroundPressure,
  shouldAutoGrowForSharedScratchBackgroundPressure,
  resolveSharedScratchAutoGrowConfig,
  currentSharedScratchDiskGb,
};
