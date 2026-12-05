/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/*
Host row normalization and availability helpers.

What belongs here:

- parsing a raw host database row into the public host API shape
- normalization helpers for host pricing, interruption policy, and tier values
- read-only operational availability checks derived from host status/heartbeat

What does not belong here:

- database loading or mutation logic
- public API handler entrypoints
- host lifecycle orchestration
- runtime deployment side effects

`hosts.ts` keeps the loader and orchestration logic while this module owns the
read-only shaping and availability rules used across that surface.
*/

import type {
  Host,
  HostBackupStatus,
  HostBeesStatus,
  HostIntegrityStatus,
  HostBillingEnforcement,
  HostBillingEnforcementState,
  HostBillingRecoveryAction,
  HostBootstrapLifecycle,
  HostBootstrapLifecycleItem,
  HostBootstrapStatus,
  HostCurrentMetrics,
  HostFundingMode,
  HostMachine,
  HostPressureState,
  HostPlacementSnapshot,
  HostInterruptionRestorePolicy,
  HostIoContainmentMetrics,
  HostMetricsHistory,
  HostPricingModel,
  HostPressureZone,
  HostPublicRouteProbe,
  HostRuntimeExceptionSummary,
  HostSpotRecoveryPolicy,
  HostSpotRecoveryState,
  HostStatus,
  HostSnapshotLaneMetrics,
  HostStorageAdmissionMetrics,
  SnapshotLaneWaitCause,
  SnapshotLaneWaiting,
} from "@cocalc/conat/hub/api/hosts";
import { SNAPSHOT_LANE_WAIT_CAUSES } from "@cocalc/conat/hub/api/hosts";
import type {
  HostManagedComponentStatus,
  ManagedComponentKind,
  ManagedComponentRuntimeState,
  ManagedComponentUpgradePolicy,
  ManagedComponentVersionState,
} from "@cocalc/conat/project-host/api";
import {
  defaultInterruptionRestorePolicy as defaultSpotInterruptionRestorePolicy,
  desiredHostState,
  desiredPricingModel as desiredPricingModelFromHost,
  effectivePricingModel as effectivePricingModelFromHost,
  spotRecoveryPolicy as spotRecoveryPolicyFromHost,
  spotRecoveryState as spotRecoveryStateFromHost,
} from "@cocalc/server/cloud/spot-restore";
import { observedHostAgentFromMetadata } from "./hosts-runtime-observation";
import {
  isPlannedProjectHostRuntimeTransitionActive,
  isProjectHostUpgradeBannerSuppressed,
} from "@cocalc/server/hosts/runtime-transition";

// This gates placement, recovery, and runtime management. Keep it short; the
// operator UI uses its own display grace so false stale dashboards do not delay
// real host repair or spot replacement.
export const HOST_OPERATIONAL_HEARTBEAT_WINDOW_MS = 2 * 60 * 1000;
const RUNTIME_FAILURES_BEFORE_DEGRADED = 2;
const HOST_RUNNING_STATUSES = new Set(["running", "active"]);
const HOST_BILLING_ENFORCEMENT_STATES = new Set<HostBillingEnforcementState>([
  "ok",
  "at_risk",
  "draining",
  "stopped_billing_blocked",
  "deprovision_pending",
  "deprovisioned_recoverable",
]);
const HOST_BILLING_RECOVERY_ACTIONS = new Set<HostBillingRecoveryAction>([
  "add_funds",
  "fix_payment",
  "support_limit_increase",
]);
const MANAGED_COMPONENT_KINDS = new Set<ManagedComponentKind>([
  "project-host",
  "conat-router",
  "conat-persist",
  "acp-worker",
]);

function normalizeHostIntegrity(
  value: unknown,
): HostIntegrityStatus | undefined {
  if (
    value == null ||
    typeof value !== "object" ||
    !["running", "stale", "missing", "unreadable"].includes(
      `${(value as any).watcher}`,
    )
  ) {
    return undefined;
  }
  return value as HostIntegrityStatus;
}

function normalizeBeesStatus(value: unknown): HostBeesStatus | undefined {
  if (
    value == null ||
    typeof value !== "object" ||
    typeof (value as any).enabled !== "boolean" ||
    typeof (value as any).running !== "boolean"
  ) {
    return undefined;
  }
  return value as HostBeesStatus;
}

function isNonNegativeNumberLike(value: unknown): boolean {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) && parsed >= 0;
}

function normalizeIoContainmentMetrics(
  value: unknown,
): HostIoContainmentMetrics | undefined {
  if (value == null || typeof value !== "object") return undefined;
  const metrics = value as Record<string, unknown>;
  if (
    typeof metrics.collected_at !== "string" ||
    !["disabled", "observe", "enforce", "invalid"].includes(
      `${metrics.policy_mode}`,
    ) ||
    typeof metrics.mountpoint !== "string" ||
    !["available", "enabled", "validated", "unsupported"].includes(
      `${metrics.capability}`,
    ) ||
    typeof metrics.pool_cgroup !== "string" ||
    !Array.isArray(metrics.devices) ||
    !Array.isArray(metrics.top_projects) ||
    !isNonNegativeNumberLike(metrics.sampled_project_count) ||
    !isNonNegativeNumberLike(metrics.total_project_count) ||
    !isNonNegativeNumberLike(metrics.stale_project_count) ||
    typeof metrics.truncated !== "boolean"
  ) {
    return undefined;
  }
  return value as HostIoContainmentMetrics;
}

function normalizeStorageAdmissionMetrics(
  value: unknown,
): HostStorageAdmissionMetrics | undefined {
  if (value == null || typeof value !== "object") return undefined;
  const metrics = value as Record<string, unknown>;
  const activeByPriority =
    metrics.active_by_priority && typeof metrics.active_by_priority === "object"
      ? (metrics.active_by_priority as Record<string, unknown>)
      : undefined;
  if (
    metrics.schema_version !== 1 ||
    typeof metrics.collected_at !== "string" ||
    !["disabled", "observe", "enforce"].includes(`${metrics.mode}`) ||
    !["normal", "contended", "emergency", "recovery"].includes(
      `${metrics.pressure_state}`,
    ) ||
    typeof metrics.state_since !== "string" ||
    activeByPriority == null ||
    ["lifecycle", "interactive", "scheduled", "scavenger"].some(
      (priority) => !isNonNegativeNumberLike(activeByPriority[priority]),
    ) ||
    [
      "lifecycle_active",
      "starting_projects",
      "stopping_projects",
      "btrfs_mutation_locks",
      "btrfs_mutation_waiters",
      "admitted_total",
      "deferred_total",
      "observed_deferral_total",
      "transition_count",
    ].some((key) => !isNonNegativeNumberLike(metrics[key]))
  ) {
    return undefined;
  }
  return value as HostStorageAdmissionMetrics;
}

function normalizeSnapshotBackupMaintenanceGate(
  value: unknown,
): HostCurrentMetrics["snapshot_backup_maintenance_gate"] {
  if (value == null || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const gate = value as Record<string, unknown>;
  if (
    typeof gate.checked_at !== "string" ||
    !Number.isFinite(Date.parse(gate.checked_at)) ||
    (gate.blocked_reason != null &&
      gate.blocked_reason !== "available_memory" &&
      gate.blocked_reason !== "memory_pressure" &&
      gate.blocked_reason !== "memory_measurement_unavailable")
  ) {
    return undefined;
  }
  return {
    checked_at: gate.checked_at,
    ...(gate.blocked_reason ? { blocked_reason: gate.blocked_reason } : {}),
    ...(gate.memory_psi_full_avg10 != null &&
    isNonNegativeNumberLike(gate.memory_psi_full_avg10)
      ? { memory_psi_full_avg10: Number(gate.memory_psi_full_avg10) }
      : {}),
    ...(gate.pressure_attribution === "bees_cgroup"
      ? { pressure_attribution: "bees_cgroup" as const }
      : {}),
  };
}

// Reasons and outcomes are fixed tokens from the host's code; anything else
// (free text, ids) drops the block rather than being stored.
const SNAPSHOT_LANE_TOKEN = /^[a-z0-9_]{1,48}$/;
// Valid tokens, but object keys with special meaning: never used as keys.
const SNAPSHOT_LANE_RESERVED = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);
const SNAPSHOT_LANE_OUTCOMES = new Set([
  "succeeded",
  "skipped",
  "deferred",
  "failed",
]);
const SNAPSHOT_LANE_MAX_REASONS = 16;
const SNAPSHOT_LANE_WAIT_CAUSE_SET: ReadonlySet<string> = new Set(
  SNAPSHOT_LANE_WAIT_CAUSES,
);

function nonNegativeInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

// The per-cause wait block: fixed cause keys, each exactly a count and the
// oldest age, plus the most failures for failure_backoff. null: malformed.
function normalizeSnapshotLaneWaiting(
  raw: unknown,
): HostSnapshotLaneMetrics["waiting"] | null {
  const isRecord = (value: unknown): value is Record<string, unknown> =>
    value != null && typeof value === "object" && !Array.isArray(value);
  if (!isRecord(raw) || Object.keys(raw).length !== 3) return null;
  const inventoryAge = nonNegativeInteger(raw.inventory_age_ms);
  if (inventoryAge == null) return null;
  const byCause = (value: unknown): SnapshotLaneWaiting | null => {
    if (!isRecord(value)) return null;
    const out: SnapshotLaneWaiting = {};
    for (const [cause, entry] of Object.entries(value)) {
      if (!SNAPSHOT_LANE_WAIT_CAUSE_SET.has(cause) || !isRecord(entry)) {
        return null;
      }
      const count = nonNegativeInteger(entry.count);
      const oldest = nonNegativeInteger(entry.oldest_age_ms);
      // the most failures: exactly on failure_backoff, never elsewhere
      const hasFailures = cause === "failure_backoff";
      const maxFailures = hasFailures
        ? nonNegativeInteger(entry.max_failures)
        : undefined;
      if (
        count == null ||
        oldest == null ||
        (hasFailures && maxFailures == null) ||
        Object.keys(entry).length !== (hasFailures ? 3 : 2)
      ) {
        return null;
      }
      out[cause as SnapshotLaneWaitCause] = {
        count,
        oldest_age_ms: oldest,
        ...(maxFailures != null ? { max_failures: maxFailures } : {}),
      };
    }
    return out;
  };
  const paying = byCause(raw.paying);
  const free = byCause(raw.free);
  if (!paying || !free) return null;
  return { inventory_age_ms: inventoryAge, paying, free };
}

function normalizeSnapshotLaneMetrics(
  value: unknown,
): HostSnapshotLaneMetrics | undefined {
  if (value == null || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const lane = value as Record<string, unknown>;
  const pending = nonNegativeInteger(lane.pending);
  const active = nonNegativeInteger(lane.active);
  const parkedMs = nonNegativeInteger(lane.parked_ms_total);
  if (
    pending == null ||
    active == null ||
    parkedMs == null ||
    typeof lane.parked !== "boolean" ||
    (lane.park_reason != null &&
      (typeof lane.park_reason !== "string" ||
        !SNAPSHOT_LANE_TOKEN.test(lane.park_reason)))
  ) {
    return undefined;
  }
  const counts = (
    raw: unknown,
    allowed: (key: string) => boolean,
  ): Record<string, number> | undefined => {
    if (raw == null || typeof raw !== "object" || Array.isArray(raw)) {
      return undefined;
    }
    const entries = Object.entries(raw as Record<string, unknown>);
    if (entries.length > SNAPSHOT_LANE_MAX_REASONS) return undefined;
    const out: Record<string, number> = {};
    for (const [key, n] of entries) {
      const count = nonNegativeInteger(n);
      if (!allowed(key) || count == null) return undefined;
      out[key] = count;
    }
    return out;
  };
  const requeued = counts(
    lane.requeued_total,
    (key) => SNAPSHOT_LANE_TOKEN.test(key) && !SNAPSHOT_LANE_RESERVED.has(key),
  );
  const completed = counts(lane.completed_10m, (key) =>
    SNAPSHOT_LANE_OUTCOMES.has(key),
  );
  if (!requeued || !completed) return undefined;
  const oldest =
    lane.oldest_pending_due_ms == null
      ? undefined
      : nonNegativeInteger(lane.oldest_pending_due_ms);
  if (lane.oldest_pending_due_ms != null && oldest == null) return undefined;
  let generationMoved: HostSnapshotLaneMetrics["generation_moved"];
  if (lane.generation_moved != null) {
    const raw = lane.generation_moved;
    if (typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const moved = raw as Record<string, unknown>;
    const keys = Object.keys(moved);
    const accepted_r1 = nonNegativeInteger(moved.accepted_r1);
    const accepted_r2 = nonNegativeInteger(moved.accepted_r2);
    const refused = nonNegativeInteger(moved.refused);
    if (
      keys.length !== 3 ||
      accepted_r1 == null ||
      accepted_r2 == null ||
      refused == null
    )
      return undefined;
    generationMoved = { accepted_r1, accepted_r2, refused };
  }
  const optionalCount = (raw: unknown): number | undefined | null =>
    raw == null ? undefined : (nonNegativeInteger(raw) ?? null);
  const promotedPending = optionalCount(lane.promoted_pending);
  const promotedLargest = optionalCount(lane.promoted_largest_account_count);
  if (promotedPending === null || promotedLargest === null) return undefined;
  let promotedDispatched: HostSnapshotLaneMetrics["promoted_dispatched_total"];
  if (lane.promoted_dispatched_total != null) {
    const raw = lane.promoted_dispatched_total;
    if (typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const dispatched = raw as Record<string, unknown>;
    const paying = nonNegativeInteger(dispatched.paying);
    const free = nonNegativeInteger(dispatched.free);
    if (Object.keys(dispatched).length !== 2 || paying == null || free == null)
      return undefined;
    promotedDispatched = { paying, free };
  }
  let waiting: HostSnapshotLaneMetrics["waiting"];
  if (lane.waiting != null) {
    const normalized = normalizeSnapshotLaneWaiting(lane.waiting);
    if (!normalized) return undefined;
    waiting = normalized;
  }
  return {
    pending,
    active,
    parked: lane.parked,
    ...(typeof lane.park_reason === "string"
      ? { park_reason: lane.park_reason }
      : {}),
    parked_ms_total: parkedMs,
    requeued_total: requeued,
    ...(oldest != null ? { oldest_pending_due_ms: oldest } : {}),
    completed_10m: completed,
    ...(generationMoved ? { generation_moved: generationMoved } : {}),
    ...(promotedPending != null ? { promoted_pending: promotedPending } : {}),
    ...(promotedLargest != null
      ? { promoted_largest_account_count: promotedLargest }
      : {}),
    ...(promotedDispatched
      ? { promoted_dispatched_total: promotedDispatched }
      : {}),
    ...(waiting ? { waiting } : {}),
  };
}

function normalizeHostPlacementSnapshot(
  value: unknown,
): HostPlacementSnapshot | undefined {
  if (value == null || typeof value !== "object") return undefined;
  const snapshot = value as Record<string, unknown>;
  if (
    typeof snapshot.observed_at !== "string" ||
    !Number.isFinite(Date.parse(snapshot.observed_at)) ||
    !Array.isArray(snapshot.cached_rootfs_images)
  ) {
    return undefined;
  }
  const cached_rootfs_images = Array.from(
    new Set(
      snapshot.cached_rootfs_images
        .filter((image): image is string => typeof image === "string")
        .map((image) => image.trim())
        .filter(Boolean),
    ),
  ).slice(0, 128);
  return {
    observed_at: snapshot.observed_at,
    cached_rootfs_images,
    rootfs_cache_truncated: snapshot.rootfs_cache_truncated === true,
  };
}

function normalizeManagedComponentUpgradePolicy(
  value: unknown,
): ManagedComponentUpgradePolicy | undefined {
  switch (`${value ?? ""}`.trim()) {
    case "restart_now":
    case "drain_then_replace":
      return `${value}`.trim() as ManagedComponentUpgradePolicy;
    default:
      return undefined;
  }
}

function hostFundingModeFromMetadata(
  metadata: any,
): HostFundingMode | undefined {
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

function normalizeString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function normalizeIsoDateString(value: unknown): string | undefined {
  const text = normalizeString(value);
  if (!text) return undefined;
  const timestamp = Date.parse(text);
  if (Number.isNaN(timestamp)) return undefined;
  return new Date(timestamp).toISOString();
}

function normalizeFiniteNumber(value: unknown): number | undefined {
  const numeric =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim()
        ? Number(value)
        : NaN;
  return Number.isFinite(numeric) ? numeric : undefined;
}

function hostBillingEnforcementFromMetadata(
  metadata: any,
): HostBillingEnforcement | undefined {
  const enforcement = metadata?.billing?.enforcement;
  if (!enforcement || typeof enforcement !== "object") return undefined;
  const state = normalizeString(enforcement.state);
  if (
    !state ||
    !HOST_BILLING_ENFORCEMENT_STATES.has(state as HostBillingEnforcementState)
  ) {
    return undefined;
  }
  const recovery_actions = Array.isArray(enforcement.recovery_actions)
    ? enforcement.recovery_actions.filter(
        (action: unknown): action is HostBillingRecoveryAction =>
          HOST_BILLING_RECOVERY_ACTIONS.has(
            normalizeString(action) as HostBillingRecoveryAction,
          ),
      )
    : undefined;
  return {
    state: state as HostBillingEnforcementState,
    reason_code: normalizeString(enforcement.reason_code),
    reason: normalizeString(enforcement.reason),
    first_detected_at: normalizeIsoDateString(enforcement.first_detected_at),
    at_risk_at: normalizeIsoDateString(enforcement.at_risk_at),
    drain_requested_at: normalizeIsoDateString(enforcement.drain_requested_at),
    drain_completed_at: normalizeIsoDateString(enforcement.drain_completed_at),
    final_backup_status:
      enforcement.final_backup_status === "unknown" ||
      enforcement.final_backup_status === "running" ||
      enforcement.final_backup_status === "succeeded" ||
      enforcement.final_backup_status === "failed"
        ? enforcement.final_backup_status
        : undefined,
    final_backup_completed_at: normalizeIsoDateString(
      enforcement.final_backup_completed_at,
    ),
    stopped_at: normalizeIsoDateString(enforcement.stopped_at),
    grace_until: normalizeIsoDateString(enforcement.grace_until),
    deprovision_after: normalizeIsoDateString(enforcement.deprovision_after),
    deprovision_requested_at: normalizeIsoDateString(
      enforcement.deprovision_requested_at,
    ),
    deprovisioned_at: normalizeIsoDateString(enforcement.deprovisioned_at),
    recovery_actions,
    hourly_cost_usd:
      typeof enforcement.hourly_cost_usd === "string" ||
      typeof enforcement.hourly_cost_usd === "number"
        ? enforcement.hourly_cost_usd
        : undefined,
    limiting_runway_hours: normalizeFiniteNumber(
      enforcement.limiting_runway_hours,
    ),
    limiting_window: normalizeString(enforcement.limiting_window),
  };
}

function normalizeManagedComponentRuntimeState(
  value: unknown,
): ManagedComponentRuntimeState | undefined {
  switch (`${value ?? ""}`.trim()) {
    case "running":
    case "stopped":
    case "disabled":
    case "unknown":
      return `${value}`.trim() as ManagedComponentRuntimeState;
    default:
      return undefined;
  }
}

function normalizeManagedComponentVersionState(
  value: unknown,
): ManagedComponentVersionState | undefined {
  switch (`${value ?? ""}`.trim()) {
    case "aligned":
    case "drifted":
    case "mixed":
    case "unknown":
      return `${value}`.trim() as ManagedComponentVersionState;
    default:
      return undefined;
  }
}

function normalizeObservedComponents(
  value: unknown,
): HostManagedComponentStatus[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const components: HostManagedComponentStatus[] = [];
  for (const entry of value) {
    const normalized = (() => {
      const component =
        `${entry?.component ?? ""}`.trim() as ManagedComponentKind;
      if (!MANAGED_COMPONENT_KINDS.has(component)) {
        return undefined;
      }
      const upgrade_policy = normalizeManagedComponentUpgradePolicy(
        entry?.upgrade_policy,
      );
      const runtime_state = normalizeManagedComponentRuntimeState(
        entry?.runtime_state,
      );
      const version_state = normalizeManagedComponentVersionState(
        entry?.version_state,
      );
      if (!upgrade_policy || !runtime_state || !version_state) {
        return undefined;
      }
      return {
        component,
        artifact: "project-host",
        upgrade_policy,
        enabled: entry?.enabled !== false,
        managed: entry?.managed !== false,
        desired_version: `${entry?.desired_version ?? ""}`.trim() || undefined,
        runtime_state,
        version_state,
        running_versions: Array.isArray(entry?.running_versions)
          ? entry.running_versions
              .map((version: any) => `${version ?? ""}`.trim())
              .filter((version: string) => !!version)
          : [],
        running_pids: Array.isArray(entry?.running_pids)
          ? entry.running_pids
              .map((pid: any) => Number(pid))
              .filter((pid: number) => Number.isInteger(pid) && pid > 0)
          : [],
      } satisfies HostManagedComponentStatus;
    })();
    if (normalized) {
      components.push(normalized);
    }
  }
  return components.length ? components : undefined;
}

export function normalizeHostPricingModel(
  value: unknown,
): HostPricingModel | undefined {
  if (value == null) return undefined;
  const normalized = `${value}`.trim().toLowerCase();
  if (normalized === "spot") return "spot";
  if (normalized === "on_demand" || normalized === "on-demand") {
    return "on_demand";
  }
  return undefined;
}

export function normalizeHostInterruptionRestorePolicy(
  value: unknown,
): HostInterruptionRestorePolicy | undefined {
  if (value == null) return undefined;
  const normalized = `${value}`.trim().toLowerCase();
  if (normalized === "immediate") return "immediate";
  if (normalized === "none") return "none";
  return undefined;
}

export function defaultInterruptionRestorePolicy(
  pricingModel?: HostPricingModel,
): HostInterruptionRestorePolicy {
  return defaultSpotInterruptionRestorePolicy(pricingModel);
}

function parseTimestampMs(value?: string): number | undefined {
  const text = `${value ?? ""}`.trim();
  if (!text) return undefined;
  const ms = new Date(text).getTime();
  return Number.isFinite(ms) ? ms : undefined;
}

function hostStatusValue(row: any): string {
  return `${row?.status ?? ""}`.trim().toLowerCase();
}

function hostLastSeenMs(row: any): number | undefined {
  if (!row?.last_seen) return undefined;
  const ts = new Date(row.last_seen as any).getTime();
  return Number.isFinite(ts) ? ts : undefined;
}

function normalizePublicRouteProbe(
  value: unknown,
): HostPublicRouteProbe | undefined {
  if (!value || typeof value !== "object") return undefined;
  const probe = value as Record<string, any>;
  const status = `${probe.status ?? ""}`.trim();
  if (!new Set(["running", "passed", "failed", "recovering"]).has(status)) {
    return undefined;
  }
  const result =
    probe.result && typeof probe.result === "object" ? probe.result : {};
  const finiteNumber = (entry: unknown): number | undefined => {
    const numeric = Number(entry);
    return Number.isFinite(numeric) ? numeric : undefined;
  };
  const nonNegativeInteger = (entry: unknown): number =>
    Math.max(0, Math.floor(finiteNumber(entry) ?? 0));
  return {
    status: status as HostPublicRouteProbe["status"],
    claimed_at: normalizeIsoDateString(probe.claimed_at),
    checked_at: normalizeIsoDateString(probe.checked_at),
    duration_ms: finiteNumber(probe.duration_ms),
    consecutive_failures: nonNegativeInteger(probe.consecutive_failures),
    consecutive_successes: nonNegativeInteger(probe.consecutive_successes),
    quarantined: probe.quarantined === true,
    error: normalizeString(probe.error),
    health_status: finiteNumber(result.health_status),
    preflight_status: finiteNumber(result.preflight_status),
    session_status: finiteNumber(result.session_status),
    edge_server: normalizeString(result.edge_server),
    cf_ray: normalizeString(result.cf_ray),
  };
}

export function computeHostOperationalAvailability(
  row: any,
  {
    includeSyntheticProbe = true,
    allowPlannedProjectHostTransition = false,
  }: {
    includeSyntheticProbe?: boolean;
    allowPlannedProjectHostTransition?: boolean;
  } = {},
): {
  operational: boolean;
  online: boolean;
  status: string;
  reason_unavailable?: string;
  unavailable_since?: string;
} {
  if (!row || row.deleted) {
    return {
      operational: false,
      online: false,
      status: hostStatusValue(row),
      reason_unavailable: "Host is deleted.",
    };
  }

  const status = hostStatusValue(row);
  if (!HOST_RUNNING_STATUSES.has(status)) {
    return {
      operational: false,
      online: false,
      status,
      reason_unavailable: `Host is ${status || "unknown"}; it must be running.`,
    };
  }

  const seenMs = hostLastSeenMs(row);
  const plannedTransitionActive = isPlannedProjectHostRuntimeTransitionActive(
    row?.metadata,
  );
  const suppressPlannedTransitionBanner =
    allowPlannedProjectHostTransition &&
    isProjectHostUpgradeBannerSuppressed(row?.metadata);
  if (plannedTransitionActive && !allowPlannedProjectHostTransition) {
    return {
      operational: false,
      online:
        seenMs != null &&
        Date.now() - seenMs <= HOST_OPERATIONAL_HEARTBEAT_WINDOW_MS,
      status,
      reason_unavailable: "Host is undergoing a planned project-host upgrade.",
    };
  }
  if (seenMs == null) {
    if (suppressPlannedTransitionBanner) {
      return { operational: true, online: true, status };
    }
    return {
      operational: false,
      online: false,
      status,
      reason_unavailable: "Host has not sent a heartbeat recently.",
    };
  }

  const online = Date.now() - seenMs <= HOST_OPERATIONAL_HEARTBEAT_WINDOW_MS;
  if (!online) {
    if (suppressPlannedTransitionBanner) {
      return { operational: true, online: true, status };
    }
    return {
      operational: false,
      online: false,
      status,
      reason_unavailable: "Host heartbeat is stale; host appears offline.",
      unavailable_since: new Date(
        seenMs + HOST_OPERATIONAL_HEARTBEAT_WINDOW_MS,
      ).toISOString(),
    };
  }

  const runtimeHealth = row?.metadata?.runtime_health;
  const runtimeStatus = `${runtimeHealth?.status ?? ""}`.trim();
  const transientRuntimeFailure =
    runtimeStatus === "degraded" &&
    runtimeHealth?.ready === false &&
    Number(runtimeHealth?.consecutive_failures) > 0 &&
    Number(runtimeHealth?.consecutive_failures) <
      RUNTIME_FAILURES_BEFORE_DEGRADED;
  const syntheticOnlyRuntimeDegradation =
    !includeSyntheticProbe &&
    runtimeStatus === "degraded" &&
    runtimeHealth?.ready === false &&
    runtimeHealth?.synthetic_probe?.status === "failed" &&
    Number(runtimeHealth?.consecutive_failures ?? 0) === 0 &&
    Number.isFinite(Number(runtimeHealth?.podman_latency_ms));
  if (!runtimeStatus || typeof runtimeHealth?.ready !== "boolean") {
    if (suppressPlannedTransitionBanner) {
      return { operational: true, online: true, status };
    }
    return {
      operational: false,
      online: true,
      status,
      reason_unavailable: "Host has not reported project runtime health.",
    };
  }
  if (
    !syntheticOnlyRuntimeDegradation &&
    !transientRuntimeFailure &&
    (runtimeStatus !== "ready" || runtimeHealth?.ready !== true)
  ) {
    if (suppressPlannedTransitionBanner) {
      return { operational: true, online: true, status };
    }
    const runtimeError = `${runtimeHealth?.error ?? ""}`.trim();
    return {
      operational: false,
      online: true,
      status,
      reason_unavailable:
        runtimeStatus === "starting"
          ? "Host project runtime is still starting."
          : runtimeError
            ? `Host project runtime is degraded: ${runtimeError}`
            : `Host project runtime is ${runtimeStatus}.`,
    };
  }

  const syntheticProbe = row?.metadata?.runtime_synthetic_probe;
  if (includeSyntheticProbe && syntheticProbe?.quarantined === true) {
    const syntheticError = `${syntheticProbe?.error ?? ""}`.trim();
    return {
      operational: false,
      online: true,
      status,
      reason_unavailable: syntheticError
        ? `Host synthetic project probe failed: ${syntheticError}`
        : "Host synthetic project probe failed.",
    };
  }

  const publicRouteProbe = row?.metadata?.public_route_probe;
  if (publicRouteProbe?.quarantined === true) {
    if (suppressPlannedTransitionBanner) {
      return { operational: true, online: true, status };
    }
    const publicRouteError = `${publicRouteProbe?.error ?? ""}`.trim();
    return {
      operational: false,
      online: true,
      status,
      reason_unavailable: publicRouteError
        ? `Host public browser route is degraded: ${publicRouteError}`
        : "Host public browser route is degraded.",
    };
  }

  return { operational: true, online: true, status };
}

export function normalizeHostTier(value: unknown): number | undefined {
  if (value == null) return undefined;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

export function parseRow(
  row: any,
  opts: {
    scope?: Host["scope"];
    access_role?: Host["access_role"];
    can_manage_access?: boolean;
    can_view_host_projects?: boolean;
    billing_owner_account_id?: string;
    owner_display_name?: string;
    owner_email_address?: string;
    owner_home_bay_id?: string | null;
    // include the runtime uid mode and OCI runtime reports (admin view)
    runtime_reports?: boolean;
    project_ram_limit_mb?: number;
    host_ram_mb?: number;
    owner_spend_limit_5h_usd?: number;
    owner_spend_limit_7d_usd?: number;
    owner_spend_5h_usd?: string;
    owner_spend_7d_usd?: string;
    owner_spend_limit_state?: Host["owner_spend_limit_state"];
    can_start?: boolean;
    can_place?: boolean;
    online?: boolean;
    reason_unavailable?: string;
    backup_status?: HostBackupStatus;
    starred?: boolean;
    metrics_history?: HostMetricsHistory;
    runtime_exception_summary?: HostRuntimeExceptionSummary;
    runtime_desired_artifacts?: {
      project_host?: string;
      project_bundle?: string;
      tools?: string;
      updated_at?: string;
    };
  } = {},
): Host {
  const metadata = row.metadata ?? {};
  const availability = computeHostOperationalAvailability(row);
  const software = metadata.software ?? {};
  const parsePositiveInt = (value: unknown): number | undefined => {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
    return Math.floor(parsed);
  };
  const parseNonNegativeNumber = (value: unknown): number | undefined => {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed < 0) return undefined;
    return parsed;
  };
  const parsePositiveNumber = (value: unknown): number | undefined => {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
    return parsed;
  };
  const normalizePressureZone = (
    value: unknown,
  ): HostPressureZone | undefined => {
    switch (`${value ?? ""}`.trim()) {
      case "normal":
      case "observe":
      case "pressure":
      case "emergency":
        return `${value}`.trim() as HostPressureZone;
      default:
        return undefined;
    }
  };
  const normalizeHostPressureState = (
    value: unknown,
  ): HostPressureState | undefined => {
    const zone = normalizePressureZone((value as any)?.zone);
    if (!zone) return undefined;
    const normalized: HostPressureState = { zone };
    const reason = `${(value as any)?.reason ?? ""}`.trim();
    if (reason) {
      normalized.reason = reason;
    }
    const since_ms = parseNonNegativeNumber((value as any)?.since_ms);
    if (since_ms != null) {
      normalized.since_ms = since_ms;
    }
    const evaluated_at_ms = parseNonNegativeNumber(
      (value as any)?.evaluated_at_ms,
    );
    if (evaluated_at_ms != null) {
      normalized.evaluated_at_ms = evaluated_at_ms;
    }
    const candidate_count = parseNonNegativeNumber(
      (value as any)?.candidate_count,
    );
    if (candidate_count != null) {
      normalized.candidate_count = candidate_count;
    }
    const settle_until_ms = parseNonNegativeNumber(
      (value as any)?.settle_until_ms,
    );
    if (settle_until_ms != null) {
      normalized.settle_until_ms = settle_until_ms;
    }
    const recent_pressure_stop_count = parseNonNegativeNumber(
      (value as any)?.recent_pressure_stop_count,
    );
    if (recent_pressure_stop_count != null) {
      normalized.recent_pressure_stop_count = recent_pressure_stop_count;
    }
    const last_action_at_ms = parseNonNegativeNumber(
      (value as any)?.last_action_at_ms,
    );
    if (last_action_at_ms != null) {
      normalized.last_action_at_ms = last_action_at_ms;
    }
    const last_action_project_id =
      `${(value as any)?.last_action_project_id ?? ""}`.trim();
    if (last_action_project_id) {
      normalized.last_action_project_id = last_action_project_id;
    }
    switch (`${(value as any)?.last_action_status ?? ""}`.trim()) {
      case "stopped":
      case "stop_failed":
      case "cooldown":
      case "no_candidates":
        normalized.last_action_status =
          `${(value as any)?.last_action_status}`.trim() as HostPressureState["last_action_status"];
        break;
    }
    const last_action_reason =
      `${(value as any)?.last_action_reason ?? ""}`.trim();
    if (last_action_reason) {
      normalized.last_action_reason = last_action_reason;
    }
    return normalized;
  };
  const lifecycleValueText = (value: unknown): string | undefined => {
    if (typeof value === "string") {
      const trimmed = value.trim();
      return trimmed || undefined;
    }
    if (typeof value === "number" && Number.isFinite(value)) {
      return `${value}`;
    }
    if (typeof value === "boolean") {
      return value ? "true" : "false";
    }
    return undefined;
  };
  const maxTimestamp = (left?: string, right?: string): string | undefined => {
    const leftMs = parseTimestampMs(left);
    const rightMs = parseTimestampMs(right);
    if (leftMs == null) return right;
    if (rightMs == null) return left;
    return leftMs >= rightMs ? left : right;
  };
  const compareNumericVersionLike = (
    left?: string,
    right?: string,
  ): number | undefined => {
    const a = `${left ?? ""}`.trim();
    const b = `${right ?? ""}`.trim();
    if (!/^\d+$/.test(a) || !/^\d+$/.test(b)) return undefined;
    const leftValue = BigInt(a);
    const rightValue = BigInt(b);
    if (leftValue === rightValue) return 0;
    return leftValue > rightValue ? 1 : -1;
  };
  const isBuildIdLike = (value?: string): boolean =>
    /^\d{8}T\d{6}Z-[a-z0-9]+(?:-dirty)?-[a-z0-9]+$/i.test(
      `${value ?? ""}`.trim(),
    );
  const chooseDesiredRuntimeArtifactVersion = (
    desiredVersion: string | undefined,
    installedVersion: string | undefined,
  ): string | undefined => {
    const desired = `${desiredVersion ?? ""}`.trim() || undefined;
    const installed = `${installedVersion ?? ""}`.trim() || undefined;
    if (!desired) return installed;
    if (!installed) return desired;
    if (isBuildIdLike(desired) && /^\d+$/.test(installed)) {
      return installed;
    }
    const comparison = compareNumericVersionLike(desired, installed);
    if (comparison != null && comparison < 0) {
      return installed;
    }
    return desired;
  };
  const normalizeLifecycleAgainstDesiredArtifacts = (
    lifecycle: HostBootstrapLifecycle | undefined,
  ): HostBootstrapLifecycle | undefined => {
    if (!lifecycle || !opts.runtime_desired_artifacts) return lifecycle;
    const overrides = new Map<string, string>();
    const desiredProjectHost = chooseDesiredRuntimeArtifactVersion(
      `${opts.runtime_desired_artifacts.project_host ?? ""}`.trim() ||
        undefined,
      `${software.project_host ?? ""}`.trim() || undefined,
    );
    const desiredProjectBundle = chooseDesiredRuntimeArtifactVersion(
      `${opts.runtime_desired_artifacts.project_bundle ?? ""}`.trim() ||
        undefined,
      `${software.project_bundle ?? ""}`.trim() || undefined,
    );
    const desiredTools = chooseDesiredRuntimeArtifactVersion(
      `${opts.runtime_desired_artifacts.tools ?? ""}`.trim() || undefined,
      `${software.tools ?? ""}`.trim() || undefined,
    );
    if (desiredProjectHost) {
      overrides.set("project_host_bundle", desiredProjectHost);
    }
    if (desiredProjectBundle) {
      overrides.set("project_bundle", desiredProjectBundle);
    }
    if (desiredTools) {
      overrides.set("tools_bundle", desiredTools);
    }
    if (overrides.size === 0) return lifecycle;
    let changed = false;
    const items = lifecycle.items.map((item) => {
      const nextDesired = overrides.get(item.key);
      if (!nextDesired) return item;
      const currentDesired = lifecycleValueText(item.desired);
      if (currentDesired === nextDesired) return item;
      changed = true;
      const installed = lifecycleValueText(item.installed);
      const nextItem: HostBootstrapLifecycleItem = {
        ...item,
        desired: nextDesired,
      };
      if (installed && installed === nextDesired) {
        nextItem.status = "match";
        delete nextItem.message;
        return nextItem;
      }
      if (installed) {
        nextItem.status = "drift";
        nextItem.message = `installed bundle ${installed} does not match desired ${nextDesired}`;
        return nextItem;
      }
      if (
        item.status === "match" ||
        /newer than desired/i.test(`${item.message ?? ""}`)
      ) {
        nextItem.status = "drift";
        nextItem.message = `installed bundle does not match desired ${nextDesired}`;
      }
      return nextItem;
    });
    if (!changed) return lifecycle;
    const driftCount = items.filter(
      (item) => item.status === "drift" || item.status === "missing",
    ).length;
    const summary_status =
      lifecycle.summary_status === "reconciling"
        ? "reconciling"
        : driftCount > 0
          ? "drifted"
          : "in_sync";
    const desired_recorded_at = maxTimestamp(
      lifecycle.desired_recorded_at,
      opts.runtime_desired_artifacts.updated_at,
    );
    return {
      ...lifecycle,
      ...(desired_recorded_at ? { desired_recorded_at } : {}),
      summary_status,
      drift_count: driftCount,
      summary_message:
        summary_status === "reconciling"
          ? lifecycle.summary_message
          : summary_status === "drifted"
            ? driftCount === 1
              ? "1 drift item detected"
              : `${driftCount} drift items detected`
            : "desired and installed software are aligned",
      items,
    };
  };
  const normalizeBootstrap = (
    bootstrap: HostBootstrapStatus | undefined,
    lifecycle: HostBootstrapLifecycle | undefined,
  ): HostBootstrapStatus | undefined => {
    if (!bootstrap || !lifecycle) return bootstrap;
    const bootstrapUpdatedMs = parseTimestampMs(bootstrap.updated_at);
    const lifecycleDesiredMs = parseTimestampMs(lifecycle.desired_recorded_at);
    const lifecycleStartedMs = parseTimestampMs(
      lifecycle.last_reconcile_started_at,
    );
    const lifecycleFinishedMs = parseTimestampMs(
      lifecycle.last_reconcile_finished_at,
    );
    if (
      lifecycle.summary_status === "in_sync" &&
      ((lifecycleFinishedMs != null &&
        (bootstrapUpdatedMs == null ||
          bootstrapUpdatedMs <= lifecycleFinishedMs)) ||
        (lifecycleDesiredMs != null &&
          (bootstrapUpdatedMs == null ||
            bootstrapUpdatedMs <= lifecycleDesiredMs)))
    ) {
      return {
        ...bootstrap,
        status: "done",
        updated_at:
          maxTimestamp(
            lifecycle.last_reconcile_finished_at,
            lifecycle.desired_recorded_at,
          ) ?? bootstrap.updated_at,
        message:
          lifecycle.summary_message ??
          bootstrap.message ??
          "Host software is in sync",
      };
    }
    if (
      lifecycle.summary_status === "reconciling" &&
      lifecycleStartedMs != null &&
      (bootstrapUpdatedMs == null || bootstrapUpdatedMs < lifecycleStartedMs)
    ) {
      return {
        ...bootstrap,
        status: "running",
        updated_at: lifecycle.last_reconcile_started_at ?? bootstrap.updated_at,
        message:
          lifecycle.summary_message ??
          bootstrap.message ??
          "Reconciling host software",
      };
    }
    return bootstrap;
  };
  const rawMachine: HostMachine | undefined = metadata.machine;
  const runtimeMetadata =
    metadata.runtime?.metadata && typeof metadata.runtime.metadata === "object"
      ? metadata.runtime.metadata
      : undefined;
  const machine: HostMachine | undefined = rawMachine
    ? {
        ...rawMachine,
        metadata: {
          ...(rawMachine.metadata ?? {}),
          ...(runtimeMetadata?.shared_disk_id != null &&
          rawMachine.metadata?.shared_disk_id == null
            ? { shared_disk_id: runtimeMetadata.shared_disk_id }
            : {}),
          ...(runtimeMetadata?.shared_disk_name != null &&
          rawMachine.metadata?.shared_disk_name == null
            ? { shared_disk_name: runtimeMetadata.shared_disk_name }
            : {}),
        },
      }
    : undefined;
  const rawCurrentMetrics = metadata.metrics?.current;
  const ioContainmentMetrics = normalizeIoContainmentMetrics(
    rawCurrentMetrics?.io_containment,
  );
  const storageAdmissionMetrics = normalizeStorageAdmissionMetrics(
    rawCurrentMetrics?.storage_admission,
  );
  const snapshotBackupMaintenanceGate = normalizeSnapshotBackupMaintenanceGate(
    rawCurrentMetrics?.snapshot_backup_maintenance_gate,
  );
  const snapshotLaneMetrics = normalizeSnapshotLaneMetrics(
    rawCurrentMetrics?.snapshot_lane,
  );
  const currentMetrics: HostCurrentMetrics | undefined =
    rawCurrentMetrics && typeof rawCurrentMetrics === "object"
      ? {
          ...(typeof rawCurrentMetrics.collected_at === "string"
            ? { collected_at: rawCurrentMetrics.collected_at }
            : {}),
          ...(parseNonNegativeNumber(rawCurrentMetrics.cpu_percent) != null
            ? {
                cpu_percent: parseNonNegativeNumber(
                  rawCurrentMetrics.cpu_percent,
                ),
              }
            : {}),
          ...(parseNonNegativeNumber(rawCurrentMetrics.load_1) != null
            ? { load_1: parseNonNegativeNumber(rawCurrentMetrics.load_1) }
            : {}),
          ...(parseNonNegativeNumber(rawCurrentMetrics.load_5) != null
            ? { load_5: parseNonNegativeNumber(rawCurrentMetrics.load_5) }
            : {}),
          ...(parseNonNegativeNumber(rawCurrentMetrics.load_15) != null
            ? { load_15: parseNonNegativeNumber(rawCurrentMetrics.load_15) }
            : {}),
          ...(parseNonNegativeNumber(rawCurrentMetrics.memory_total_bytes) !=
          null
            ? {
                memory_total_bytes: parseNonNegativeNumber(
                  rawCurrentMetrics.memory_total_bytes,
                ),
              }
            : {}),
          ...(parseNonNegativeNumber(rawCurrentMetrics.memory_used_bytes) !=
          null
            ? {
                memory_used_bytes: parseNonNegativeNumber(
                  rawCurrentMetrics.memory_used_bytes,
                ),
              }
            : {}),
          ...(parseNonNegativeNumber(
            rawCurrentMetrics.memory_available_bytes,
          ) != null
            ? {
                memory_available_bytes: parseNonNegativeNumber(
                  rawCurrentMetrics.memory_available_bytes,
                ),
              }
            : {}),
          ...(parseNonNegativeNumber(rawCurrentMetrics.memory_used_percent) !=
          null
            ? {
                memory_used_percent: parseNonNegativeNumber(
                  rawCurrentMetrics.memory_used_percent,
                ),
              }
            : {}),
          ...(parseNonNegativeNumber(rawCurrentMetrics.swap_total_bytes) != null
            ? {
                swap_total_bytes: parseNonNegativeNumber(
                  rawCurrentMetrics.swap_total_bytes,
                ),
              }
            : {}),
          ...(parseNonNegativeNumber(rawCurrentMetrics.root_disk_total_bytes) !=
          null
            ? {
                root_disk_total_bytes: parseNonNegativeNumber(
                  rawCurrentMetrics.root_disk_total_bytes,
                ),
              }
            : {}),
          ...(parseNonNegativeNumber(rawCurrentMetrics.root_disk_used_bytes) !=
          null
            ? {
                root_disk_used_bytes: parseNonNegativeNumber(
                  rawCurrentMetrics.root_disk_used_bytes,
                ),
              }
            : {}),
          ...(parseNonNegativeNumber(
            rawCurrentMetrics.root_disk_available_bytes,
          ) != null
            ? {
                root_disk_available_bytes: parseNonNegativeNumber(
                  rawCurrentMetrics.root_disk_available_bytes,
                ),
              }
            : {}),
          ...(parseNonNegativeNumber(
            rawCurrentMetrics.root_disk_used_percent,
          ) != null
            ? {
                root_disk_used_percent: parseNonNegativeNumber(
                  rawCurrentMetrics.root_disk_used_percent,
                ),
              }
            : {}),
          ...(parseNonNegativeNumber(rawCurrentMetrics.swap_used_bytes) != null
            ? {
                swap_used_bytes: parseNonNegativeNumber(
                  rawCurrentMetrics.swap_used_bytes,
                ),
              }
            : {}),
          ...(parseNonNegativeNumber(
            rawCurrentMetrics.disk_device_total_bytes,
          ) != null
            ? {
                disk_device_total_bytes: parseNonNegativeNumber(
                  rawCurrentMetrics.disk_device_total_bytes,
                ),
              }
            : {}),
          ...(parseNonNegativeNumber(
            rawCurrentMetrics.disk_device_used_bytes,
          ) != null
            ? {
                disk_device_used_bytes: parseNonNegativeNumber(
                  rawCurrentMetrics.disk_device_used_bytes,
                ),
              }
            : {}),
          ...(parseNonNegativeNumber(
            rawCurrentMetrics.disk_unallocated_bytes,
          ) != null
            ? {
                disk_unallocated_bytes: parseNonNegativeNumber(
                  rawCurrentMetrics.disk_unallocated_bytes,
                ),
              }
            : {}),
          ...(parseNonNegativeNumber(
            rawCurrentMetrics.shared_scratch_total_bytes,
          ) != null
            ? {
                shared_scratch_total_bytes: parseNonNegativeNumber(
                  rawCurrentMetrics.shared_scratch_total_bytes,
                ),
              }
            : {}),
          ...(parseNonNegativeNumber(
            rawCurrentMetrics.shared_scratch_used_bytes,
          ) != null
            ? {
                shared_scratch_used_bytes: parseNonNegativeNumber(
                  rawCurrentMetrics.shared_scratch_used_bytes,
                ),
              }
            : {}),
          ...(parseNonNegativeNumber(
            rawCurrentMetrics.shared_scratch_available_bytes,
          ) != null
            ? {
                shared_scratch_available_bytes: parseNonNegativeNumber(
                  rawCurrentMetrics.shared_scratch_available_bytes,
                ),
              }
            : {}),
          ...(parseNonNegativeNumber(
            rawCurrentMetrics.btrfs_data_total_bytes,
          ) != null
            ? {
                btrfs_data_total_bytes: parseNonNegativeNumber(
                  rawCurrentMetrics.btrfs_data_total_bytes,
                ),
              }
            : {}),
          ...(parseNonNegativeNumber(rawCurrentMetrics.btrfs_data_used_bytes) !=
          null
            ? {
                btrfs_data_used_bytes: parseNonNegativeNumber(
                  rawCurrentMetrics.btrfs_data_used_bytes,
                ),
              }
            : {}),
          ...(parseNonNegativeNumber(
            rawCurrentMetrics.btrfs_metadata_total_bytes,
          ) != null
            ? {
                btrfs_metadata_total_bytes: parseNonNegativeNumber(
                  rawCurrentMetrics.btrfs_metadata_total_bytes,
                ),
              }
            : {}),
          ...(parseNonNegativeNumber(
            rawCurrentMetrics.btrfs_metadata_used_bytes,
          ) != null
            ? {
                btrfs_metadata_used_bytes: parseNonNegativeNumber(
                  rawCurrentMetrics.btrfs_metadata_used_bytes,
                ),
              }
            : {}),
          ...(parseNonNegativeNumber(
            rawCurrentMetrics.btrfs_system_total_bytes,
          ) != null
            ? {
                btrfs_system_total_bytes: parseNonNegativeNumber(
                  rawCurrentMetrics.btrfs_system_total_bytes,
                ),
              }
            : {}),
          ...(parseNonNegativeNumber(
            rawCurrentMetrics.btrfs_system_used_bytes,
          ) != null
            ? {
                btrfs_system_used_bytes: parseNonNegativeNumber(
                  rawCurrentMetrics.btrfs_system_used_bytes,
                ),
              }
            : {}),
          ...(parseNonNegativeNumber(
            rawCurrentMetrics.btrfs_global_reserve_total_bytes,
          ) != null
            ? {
                btrfs_global_reserve_total_bytes: parseNonNegativeNumber(
                  rawCurrentMetrics.btrfs_global_reserve_total_bytes,
                ),
              }
            : {}),
          ...(parseNonNegativeNumber(
            rawCurrentMetrics.btrfs_global_reserve_used_bytes,
          ) != null
            ? {
                btrfs_global_reserve_used_bytes: parseNonNegativeNumber(
                  rawCurrentMetrics.btrfs_global_reserve_used_bytes,
                ),
              }
            : {}),
          ...(parseNonNegativeNumber(
            rawCurrentMetrics.disk_available_conservative_bytes,
          ) != null
            ? {
                disk_available_conservative_bytes: parseNonNegativeNumber(
                  rawCurrentMetrics.disk_available_conservative_bytes,
                ),
              }
            : {}),
          ...(parseNonNegativeNumber(
            rawCurrentMetrics.disk_available_for_admission_bytes,
          ) != null
            ? {
                disk_available_for_admission_bytes: parseNonNegativeNumber(
                  rawCurrentMetrics.disk_available_for_admission_bytes,
                ),
              }
            : {}),
          ...(parseNonNegativeNumber(rawCurrentMetrics.reservation_bytes) !=
          null
            ? {
                reservation_bytes: parseNonNegativeNumber(
                  rawCurrentMetrics.reservation_bytes,
                ),
              }
            : {}),
          ...(parseNonNegativeNumber(
            rawCurrentMetrics.assigned_project_count,
          ) != null
            ? {
                assigned_project_count: parseNonNegativeNumber(
                  rawCurrentMetrics.assigned_project_count,
                ),
              }
            : {}),
          ...(parseNonNegativeNumber(rawCurrentMetrics.running_project_count) !=
          null
            ? {
                running_project_count: parseNonNegativeNumber(
                  rawCurrentMetrics.running_project_count,
                ),
              }
            : {}),
          ...(parseNonNegativeNumber(
            rawCurrentMetrics.starting_project_count,
          ) != null
            ? {
                starting_project_count: parseNonNegativeNumber(
                  rawCurrentMetrics.starting_project_count,
                ),
              }
            : {}),
          ...(parseNonNegativeNumber(
            rawCurrentMetrics.stopping_project_count,
          ) != null
            ? {
                stopping_project_count: parseNonNegativeNumber(
                  rawCurrentMetrics.stopping_project_count,
                ),
              }
            : {}),
          ...(ioContainmentMetrics != null
            ? { io_containment: ioContainmentMetrics }
            : {}),
          ...(storageAdmissionMetrics != null
            ? { storage_admission: storageAdmissionMetrics }
            : {}),
          ...(snapshotBackupMaintenanceGate != null
            ? {
                snapshot_backup_maintenance_gate: snapshotBackupMaintenanceGate,
              }
            : {}),
          ...(snapshotLaneMetrics != null
            ? { snapshot_lane: snapshotLaneMetrics }
            : {}),
        }
      : undefined;
  const rawBootstrap = metadata.bootstrap;
  const bootstrap: HostBootstrapStatus | undefined =
    rawBootstrap && typeof rawBootstrap === "object"
      ? {
          ...(typeof rawBootstrap.status === "string"
            ? { status: rawBootstrap.status }
            : {}),
          ...(typeof rawBootstrap.updated_at === "string"
            ? { updated_at: rawBootstrap.updated_at }
            : {}),
          ...(typeof rawBootstrap.message === "string"
            ? { message: rawBootstrap.message }
            : {}),
        }
      : undefined;
  const rawBootstrapLifecycle = metadata.bootstrap_lifecycle;
  const bootstrapLifecycle: HostBootstrapLifecycle | undefined =
    rawBootstrapLifecycle && typeof rawBootstrapLifecycle === "object"
      ? (() => {
          const parseLifecycleValue = (
            value: unknown,
          ): string | boolean | number | null | undefined => {
            if (typeof value === "string") {
              const trimmed = value.trim();
              return trimmed || undefined;
            }
            if (typeof value === "boolean") return value;
            if (typeof value === "number" && Number.isFinite(value)) {
              return value;
            }
            if (value === null) return null;
            return undefined;
          };
          const parseLifecycleStatus = (
            value: unknown,
          ):
            | HostBootstrapLifecycle["summary_status"]
            | HostBootstrapLifecycleItem["status"]
            | undefined => {
            const status = `${value ?? ""}`.trim();
            if (
              status === "in_sync" ||
              status === "drifted" ||
              status === "reconciling" ||
              status === "error" ||
              status === "unknown" ||
              status === "match" ||
              status === "drift" ||
              status === "missing" ||
              status === "disabled"
            ) {
              return status as
                | HostBootstrapLifecycle["summary_status"]
                | HostBootstrapLifecycleItem["status"];
            }
            return undefined;
          };
          const items = Array.isArray(rawBootstrapLifecycle.items)
            ? rawBootstrapLifecycle.items
                .map((item): HostBootstrapLifecycleItem | undefined => {
                  if (!item || typeof item !== "object") return undefined;
                  const key =
                    typeof item.key === "string" ? item.key.trim() : "";
                  const label =
                    typeof item.label === "string" ? item.label.trim() : "";
                  const status = parseLifecycleStatus(item.status);
                  if (!key || !label || !status) return undefined;
                  return {
                    key,
                    label,
                    status: status as HostBootstrapLifecycleItem["status"],
                    ...(parseLifecycleValue(item.desired) !== undefined
                      ? { desired: parseLifecycleValue(item.desired) }
                      : {}),
                    ...(parseLifecycleValue(item.installed) !== undefined
                      ? { installed: parseLifecycleValue(item.installed) }
                      : {}),
                    ...(typeof item.message === "string" && item.message.trim()
                      ? { message: item.message.trim() }
                      : {}),
                  };
                })
                .filter(
                  (item): item is HostBootstrapLifecycleItem =>
                    item !== undefined,
                )
            : [];
          const summaryStatus = parseLifecycleStatus(
            rawBootstrapLifecycle.summary_status,
          ) as HostBootstrapLifecycle["summary_status"] | undefined;
          if (!summaryStatus) return undefined;
          return {
            ...(typeof rawBootstrapLifecycle.bootstrap_dir === "string" &&
            rawBootstrapLifecycle.bootstrap_dir.trim()
              ? { bootstrap_dir: rawBootstrapLifecycle.bootstrap_dir.trim() }
              : {}),
            ...(typeof rawBootstrapLifecycle.desired_recorded_at === "string"
              ? {
                  desired_recorded_at:
                    rawBootstrapLifecycle.desired_recorded_at,
                }
              : {}),
            ...(typeof rawBootstrapLifecycle.installed_recorded_at === "string"
              ? {
                  installed_recorded_at:
                    rawBootstrapLifecycle.installed_recorded_at,
                }
              : {}),
            ...(typeof rawBootstrapLifecycle.current_operation === "string"
              ? { current_operation: rawBootstrapLifecycle.current_operation }
              : {}),
            ...(typeof rawBootstrapLifecycle.last_provision_result === "string"
              ? {
                  last_provision_result:
                    rawBootstrapLifecycle.last_provision_result,
                }
              : {}),
            ...(typeof rawBootstrapLifecycle.last_provision_started_at ===
            "string"
              ? {
                  last_provision_started_at:
                    rawBootstrapLifecycle.last_provision_started_at,
                }
              : {}),
            ...(typeof rawBootstrapLifecycle.last_provision_finished_at ===
            "string"
              ? {
                  last_provision_finished_at:
                    rawBootstrapLifecycle.last_provision_finished_at,
                }
              : {}),
            ...(typeof rawBootstrapLifecycle.last_reconcile_result === "string"
              ? {
                  last_reconcile_result:
                    rawBootstrapLifecycle.last_reconcile_result,
                }
              : {}),
            ...(typeof rawBootstrapLifecycle.last_reconcile_started_at ===
            "string"
              ? {
                  last_reconcile_started_at:
                    rawBootstrapLifecycle.last_reconcile_started_at,
                }
              : {}),
            ...(typeof rawBootstrapLifecycle.last_reconcile_finished_at ===
            "string"
              ? {
                  last_reconcile_finished_at:
                    rawBootstrapLifecycle.last_reconcile_finished_at,
                }
              : {}),
            ...(typeof rawBootstrapLifecycle.last_error === "string" &&
            rawBootstrapLifecycle.last_error.trim()
              ? { last_error: rawBootstrapLifecycle.last_error.trim() }
              : {}),
            summary_status: summaryStatus,
            ...(typeof rawBootstrapLifecycle.summary_message === "string" &&
            rawBootstrapLifecycle.summary_message.trim()
              ? {
                  summary_message: rawBootstrapLifecycle.summary_message.trim(),
                }
              : {}),
            drift_count:
              parseNonNegativeNumber(rawBootstrapLifecycle.drift_count) ?? 0,
            items,
          };
        })()
      : undefined;
  const rawStatus = String(row.status ?? "");
  const normalizedStatus =
    rawStatus === "active" ? "running" : rawStatus || "off";
  const normalizedBootstrapLifecycle =
    normalizeLifecycleAgainstDesiredArtifacts(bootstrapLifecycle);
  const normalizedBootstrap = normalizeBootstrap(
    bootstrap,
    normalizedBootstrapLifecycle,
  );
  const pricingModel =
    normalizeHostPricingModel(metadata.pricing_model) ?? "on_demand";
  const desiredPricingModel = desiredPricingModelFromHost({
    status: normalizedStatus,
    metadata,
  });
  const effectivePricingModel = effectivePricingModelFromHost({
    status: normalizedStatus,
    metadata,
  });
  const interruptionRestorePolicy =
    normalizeHostInterruptionRestorePolicy(
      metadata.interruption_restore_policy,
    ) ?? defaultInterruptionRestorePolicy(desiredPricingModel);
  const spotRecoveryPolicy = spotRecoveryPolicyFromHost({
    status: normalizedStatus,
    metadata,
  });
  const spotRecoveryState = spotRecoveryStateFromHost({
    status: normalizedStatus,
    metadata,
  });
  const desiredState = desiredHostState({
    status: normalizedStatus,
    metadata,
  });
  return {
    id: row.id,
    name: row.name ?? "Host",
    owner: metadata.owner ?? "",
    bay_id: row.bay_id ?? null,
    region: row.region ?? "",
    size: metadata.size ?? "",
    host_cpu_count: parsePositiveInt(metadata.host_cpu_count),
    host_ram_gb: parsePositiveInt(metadata.host_ram_gb),
    gpu: !!metadata.gpu,
    status: normalizedStatus as HostStatus,
    updated: row.updated ? new Date(row.updated).toISOString() : undefined,
    reprovision_required: !!metadata.reprovision_required,
    version: row.version ?? software.project_host,
    project_host_build_id: software.project_host_build_id,
    project_bundle_version: software.project_bundle,
    project_bundle_build_id: software.project_bundle_build_id,
    tools_version: software.tools,
    container_runtime_version: software.container_runtime,
    host_session_id: metadata.host_session_id,
    host_session_started_at: metadata.host_session_started_at,
    public_route_probe: normalizePublicRouteProbe(metadata.public_route_probe),
    bees: normalizeBeesStatus(metadata.bees),
    host_integrity: normalizeHostIntegrity(metadata.host_integrity),
    metrics:
      currentMetrics || opts.metrics_history
        ? {
            ...(currentMetrics ? { current: currentMetrics } : {}),
            ...(opts.metrics_history ? { history: opts.metrics_history } : {}),
          }
        : undefined,
    pressure: normalizeHostPressureState(metadata.pressure),
    placement: normalizeHostPlacementSnapshot(metadata.placement),
    machine,
    provider_instance_id: metadata.runtime?.instance_id,
    public_ip: metadata.runtime?.public_ip,
    private_ip: metadata.runtime?.private_ip,
    network_observed_at: metadata.runtime?.observed_at,
    public_url: row.public_url ?? null,
    internal_url: row.internal_url ?? null,
    ssh_server: row.ssh_server ?? null,
    last_error: metadata.last_error,
    last_error_at: metadata.last_error_at,
    projects: row.capacity?.projects ?? 0,
    last_seen: row.last_seen
      ? new Date(row.last_seen).toISOString()
      : undefined,
    tier: normalizeHostTier(row.tier),
    scope: opts.scope,
    access_role: opts.access_role,
    can_manage_access: opts.can_manage_access,
    can_view_host_projects: opts.can_view_host_projects,
    billing_owner_account_id:
      opts.billing_owner_account_id ??
      (typeof metadata.owner === "string" ? metadata.owner : undefined),
    owner_display_name: opts.owner_display_name,
    owner_email_address: opts.owner_email_address,
    owner_home_bay_id: opts.owner_home_bay_id,
    ...(opts.runtime_reports
      ? {
          runtime_uid_mode: metadata.runtime_uid_mode ?? null,
          oci_runtime: metadata.oci_runtime ?? null,
        }
      : {}),
    project_ram_limit_mb:
      opts.project_ram_limit_mb ??
      parsePositiveInt(metadata.resources?.project_ram_limit_mb),
    host_ram_mb:
      opts.host_ram_mb ??
      parsePositiveInt(metadata.host_ram_mb) ??
      (parsePositiveInt(metadata.host_ram_gb) != null
        ? parsePositiveInt(metadata.host_ram_gb)! * 1024
        : undefined),
    owner_spend_limit_5h_usd:
      opts.owner_spend_limit_5h_usd ??
      parsePositiveNumber(metadata.billing?.owner_spend_limit_5h_usd),
    owner_spend_limit_7d_usd:
      opts.owner_spend_limit_7d_usd ??
      parsePositiveNumber(metadata.billing?.owner_spend_limit_7d_usd),
    owner_spend_5h_usd: opts.owner_spend_5h_usd,
    owner_spend_7d_usd: opts.owner_spend_7d_usd,
    owner_spend_limit_state:
      opts.owner_spend_limit_state ??
      metadata.billing?.owner_spend_limit_status?.state,
    can_start: opts.can_start,
    can_place: opts.can_place,
    online: opts.online ?? availability.online,
    reason_unavailable:
      opts.reason_unavailable ??
      (availability.operational ? undefined : availability.reason_unavailable),
    starred: opts.starred,
    funding_mode: hostFundingModeFromMetadata(metadata),
    billing_enforcement: hostBillingEnforcementFromMetadata(metadata),
    pricing_model: pricingModel,
    desired_pricing_model: desiredPricingModel,
    effective_pricing_model: effectivePricingModel,
    interruption_restore_policy: interruptionRestorePolicy,
    spot_recovery_policy: spotRecoveryPolicy as
      | HostSpotRecoveryPolicy
      | undefined,
    spot_recovery_state: spotRecoveryState as HostSpotRecoveryState | undefined,
    recovery_phase: spotRecoveryState?.phase,
    desired_state: desiredState,
    last_action: metadata.last_action,
    last_action_at: metadata.last_action_at,
    last_action_status: metadata.last_action_status,
    last_action_error: metadata.last_action_error,
    provider_observed_at: metadata.runtime?.observed_at,
    observed_host_agent: observedHostAgentFromMetadata(row),
    observed_components: normalizeObservedComponents(
      metadata.observed_components,
    ),
    runtime_exception_summary: opts.runtime_exception_summary,
    deleted: row.deleted ? new Date(row.deleted).toISOString() : undefined,
    deletion_protection: row.deletion_protection === true,
    backup_status: opts.backup_status,
    bootstrap: normalizedBootstrap,
    bootstrap_lifecycle: normalizedBootstrapLifecycle,
  };
}
