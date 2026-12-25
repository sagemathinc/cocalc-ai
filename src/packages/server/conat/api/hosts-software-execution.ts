/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/*
Host software upgrade and managed-component rollout execution helpers.

What belongs here:

- the side-effecting execution flow for host software upgrades
- the side-effecting execution flow for managed-component rollouts
- the project-host-specific post-rollout checks that detect local rollback and
  record last-known-good versions

What does not belong here:

- public API handler entrypoints
- LRO enqueue / orchestration
- host status observation
- generic host lifecycle operations

`hosts.ts` keeps the public wrappers and dependency wiring while this module
contains the execution logic itself.
*/

import type {
  HostSoftwareChannel,
  HostSoftwareArtifact,
  HostSoftwareUpgradeResponse,
  HostSoftwareUpgradeTarget,
} from "@cocalc/conat/hub/api/hosts";
import type {
  HostAgentStatus,
  HostManagedComponentRolloutResult,
  HostManagedComponentRolloutRequest,
  HostManagedComponentRolloutResponse,
  HostManagedComponentStatus,
  HostRuntimeLogSource,
  HostRuntimeRetentionPolicy,
} from "@cocalc/conat/project-host/api";
import { installedProjectHostArtifactVersion } from "./hosts-runtime-observation";
import { defaultHostRuntimeRetentionPolicy } from "./hosts-runtime-retention-policy";
import { runtimeDeploymentsForAlignedProjectHostVersion } from "./hosts-runtime-deployment-planning";

const ROLLOUT_DIAGNOSTIC_LINES = 25;
const PROJECT_HOST_ROLLOUT_SETTLE_TIMEOUT_MS = 150_000;
const PROJECT_HOST_ROLLOUT_POLL_MS = 5_000;
const PROJECT_HOST_ROLLOUT_MIN_OBSERVATION_MS = 30_000;
// waitFor retries a ping until it answers or this budget runs out, so an
// answering host passes at once. The budget covers a project-host that was
// just restarted (for example by the previous step of the same rollout) and
// whose host-control service is still coming up: 8s was not enough there,
// and a rollout then failed with "host-control service unavailable" seconds
// before the host would have answered.
const HOST_UPGRADE_CONTROL_PREFLIGHT_TIMEOUT_MS = 90_000;
const MANAGED_COMPONENT_ROLLOUT_RPC_TIMEOUT_MS = 30_000;
// Creating a host-control client resolves routes and may wait on a connection
// to a host that is restarting; it must not block a rollout indefinitely.
const HOST_CONTROL_CLIENT_TIMEOUT_MS = 30_000;
// Collecting host logs for a rollout error must not hold the operation open:
// the host may be the very thing that is not answering.
const ROLLOUT_DIAGNOSTIC_TIMEOUT_MS = 30_000;
const ROLLOUT_DIAGNOSTIC_CALL_TIMEOUT_MS = 10_000;
// A verification call is never started with less than this budget left: a
// call with a 1 ms budget always times out and only hides the real error.
const MANAGED_COMPONENT_VERIFY_MIN_CALL_BUDGET_MS = 1_000;

export type HostSoftwareRolloutProgressUpdate = {
  rollout_phase: string;
  rollout_phase_label: string;
  rollout_phase_owner:
    | "artifact installation"
    | "host-control preflight"
    | "project-host activation"
    | "managed component alignment";
  rollout_target_version?: string;
  rollout_observed_version?: string;
  rollout_previous_version?: string;
  rollout_deadline_at?: string;
  rollout_elapsed_ms?: number;
};

// A component's debug log, then its stdout/stderr file, which holds a crash
// trace when the component exits before becoming healthy.
const RUNTIME_LOG_SOURCES_BY_COMPONENT: Partial<
  Record<
    HostManagedComponentRolloutRequest["components"][number],
    HostRuntimeLogSource[]
  >
> = {
  "project-host": ["project-host", "project-host-stdio"],
  "conat-router": ["conat-router", "conat-router-stdio"],
  "conat-persist": ["conat-persist", "conat-persist-stdio"],
  "acp-worker": ["acp-worker"],
};

function uniqueRuntimeLogSourcesForComponents(
  components: HostManagedComponentRolloutRequest["components"],
): HostRuntimeLogSource[] {
  const requested = new Set<HostRuntimeLogSource>(["supervision-events"]);
  for (const component of components) {
    for (const source of RUNTIME_LOG_SOURCES_BY_COMPONENT[component] ?? []) {
      requested.add(source);
    }
  }
  return [...requested];
}

function trimRuntimeLogText(text?: string): string | undefined {
  const normalized = `${text ?? ""}`.trim();
  return normalized || undefined;
}

// Each bounded wait in a rollout names its step, so a timeout says which
// call did not return (a host-control connection, a status read, a row
// reload or the rollout request itself) instead of one generic message.
export type RolloutWaitStep =
  | "rollout_request_ack"
  | "host_control_connect"
  | "status_read"
  | "row_load"
  | "diagnostics_read";

const ROLLOUT_WAIT_STEP_LABEL: Record<RolloutWaitStep, string> = {
  rollout_request_ack: "managed component rollout RPC",
  host_control_connect: "host-control connection",
  status_read: "host status read",
  row_load: "host record reload",
  diagnostics_read: "host diagnostics read",
};

class ManagedComponentRolloutRpcTimeoutError extends Error {
  readonly step: RolloutWaitStep;
  readonly code: `${RolloutWaitStep}_timeout`;
  constructor(timeoutMs: number, step: RolloutWaitStep) {
    super(
      `${ROLLOUT_WAIT_STEP_LABEL[step]} did not return within ${timeoutMs}ms`,
    );
    this.name = "ManagedComponentRolloutRpcTimeoutError";
    this.step = step;
    this.code = `${step}_timeout`;
  }
}

function rolloutWaitErrorCode(err: unknown): string {
  return err instanceof ManagedComponentRolloutRpcTimeoutError
    ? err.code
    : "error";
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : `${err}`;
}

// Thrown (and caught) inside the verification loop when the window has less
// than the minimum call budget left; it is never reported as a host error.
class ManagedComponentVerifyBudgetExhausted extends Error {
  constructor() {
    super("managed component verification window exhausted");
    this.name = "ManagedComponentVerifyBudgetExhausted";
  }
}

// The text after "could not be verified: ". A real (non-timeout) error comes
// first; otherwise the FIRST timeout, never a later one. Other kinds and the
// last completed status read follow, so no evidence is dropped.
function managedComponentVerifyErrorSummary({
  firstErrors,
  lastError,
  lastObservedFailures,
}: {
  firstErrors: Map<string, unknown>;
  lastError: unknown;
  lastObservedFailures?: string[];
}): string {
  const primary =
    firstErrors.get("error") ?? firstErrors.values().next().value ?? lastError;
  const parts = [errorMessage(primary)];
  const others = [...firstErrors.entries()]
    .filter(([, err]) => err !== primary)
    .map(([code, err]) => `${code}: ${errorMessage(err)}`);
  if (others.length > 0) {
    parts.push(`also ${others.join("; ")}`);
  }
  if (lastObservedFailures != null) {
    parts.push(
      `last completed status read: ${
        lastObservedFailures.length > 0
          ? lastObservedFailures.join("; ")
          : "aligned"
      }`,
    );
  }
  return parts.join("; ");
}

async function withTimeout<T>({
  promise,
  timeoutMs,
  step,
}: {
  promise: Promise<T>;
  timeoutMs: number;
  step: RolloutWaitStep;
}): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined = undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(
          () =>
            reject(new ManagedComponentRolloutRpcTimeoutError(timeoutMs, step)),
          timeoutMs,
        );
        timeout.unref?.();
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

function assumedManagedComponentRolloutResponse(
  components: HostManagedComponentRolloutRequest["components"],
): HostManagedComponentRolloutResponse {
  return {
    results: components.map((component) => {
      switch (component) {
        case "project-host":
          return {
            component,
            action: "restart_scheduled",
            message:
              "project-host rollout RPC timed out; verifying host convergence",
          };
        case "conat-router":
        case "conat-persist":
          return {
            component,
            action: "restarted",
            message:
              "managed component rollout RPC timed out; verifying host convergence",
          };
        case "acp-worker":
          return {
            component,
            action: "drain_requested",
            message:
              "managed component rollout RPC timed out; verifying host convergence",
          };
      }
    }),
  };
}

function normalizeObservedVersion(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed || undefined;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return `${value}`;
  }
  return undefined;
}

function observedInstalledBootstrapVersionFromRow(
  row: any,
): string | undefined {
  const lifecycleInstalled = Array.isArray(
    row?.metadata?.bootstrap_lifecycle?.items,
  )
    ? row.metadata.bootstrap_lifecycle.items.find(
        (item: any) => `${item?.key ?? ""}`.trim() === "bootstrap",
      )?.installed
    : undefined;
  return normalizeObservedVersion(lifecycleInstalled);
}

function versionsMatch({
  desired,
  installed,
}: {
  desired?: string;
  installed?: string;
}): boolean {
  const normalizedDesired = normalizeObservedVersion(desired);
  const normalizedInstalled = normalizeObservedVersion(installed);
  if (!normalizedDesired || !normalizedInstalled) return false;
  return (
    normalizedDesired === normalizedInstalled ||
    normalizedDesired.startsWith(normalizedInstalled) ||
    normalizedInstalled.startsWith(normalizedDesired)
  );
}

async function fetchTextWithTimeout(
  url: string,
  timeoutMs: number,
): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response: Response;
  try {
    response = await fetch(url, { signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
  return await response.text();
}

async function resolveBootstrapUpgradeVersion({
  target,
  resolvedBaseUrl,
}: {
  target: HostSoftwareUpgradeTarget;
  resolvedBaseUrl?: string;
}): Promise<string> {
  const explicit = `${target.version ?? ""}`.trim();
  if (explicit) return explicit;
  const channel = (
    target.channel === "staging" ? "staging" : "latest"
  ) as HostSoftwareChannel;
  if (!resolvedBaseUrl) {
    return channel;
  }
  const shaUrl = `${resolvedBaseUrl.replace(/\/+$/, "")}/bootstrap/${channel}/bootstrap.py.sha256`;
  try {
    const text = await fetchTextWithTimeout(shaUrl, 8_000);
    const sha = text.trim().split(/\s+/)[0];
    return sha || channel;
  } catch {
    return channel;
  }
}

type DirectHostSoftwareArtifact = Exclude<
  HostSoftwareArtifact,
  "bootstrap-environment"
>;

type DirectHostSoftwareUpgradeTarget = Omit<
  HostSoftwareUpgradeTarget,
  "artifact"
> & {
  artifact: DirectHostSoftwareArtifact;
};

function observedInstalledProjectHostVersionFromRow(
  row: any,
): string | undefined {
  const inventoryVersion = Array.isArray(row?.metadata?.software_inventory)
    ? row.metadata.software_inventory.find(
        (entry: any) => `${entry?.artifact ?? ""}`.trim() === "project-host",
      )?.current_version
    : undefined;
  const lifecycleInstalled = Array.isArray(
    row?.metadata?.bootstrap_lifecycle?.items,
  )
    ? row.metadata.bootstrap_lifecycle.items.find(
        (item: any) => `${item?.key ?? ""}`.trim() === "project_host_bundle",
      )?.installed
    : undefined;
  return (
    normalizeObservedVersion(inventoryVersion) ??
    normalizeObservedVersion(lifecycleInstalled)
  );
}

function observedInstalledProjectHostBuildIdFromRow(
  row: any,
): string | undefined {
  const inventoryBuildId = Array.isArray(row?.metadata?.software_inventory)
    ? row.metadata.software_inventory.find(
        (entry: any) => `${entry?.artifact ?? ""}`.trim() === "project-host",
      )?.current_build_id
    : undefined;
  return (
    normalizeObservedVersion(inventoryBuildId) ??
    normalizeObservedVersion(row?.metadata?.software?.project_host_build_id)
  );
}

function normalizeObservedProjectHostRolloutVersion({
  row,
  desiredVersion,
  observedVersion,
}: {
  row: any;
  desiredVersion?: string;
  observedVersion?: string;
}): string | undefined {
  const normalized = normalizeObservedVersion(observedVersion);
  if (!normalized) return undefined;
  const currentVersion = observedInstalledProjectHostVersionFromRow(row);
  const currentBuildId = observedInstalledProjectHostBuildIdFromRow(row);
  if (
    desiredVersion &&
    currentVersion === desiredVersion &&
    currentBuildId &&
    normalized === currentBuildId
  ) {
    return desiredVersion;
  }
  return normalized;
}

function observedRunningProjectHostVersion(
  statuses?: HostManagedComponentStatus[],
): string | undefined {
  const projectHost = (statuses ?? []).find(
    (status) => status.component === "project-host",
  );
  const versions = [
    ...new Set(
      (projectHost?.running_versions ?? [])
        .map((version) => normalizeObservedVersion(version))
        .filter((version): version is string => version != null),
    ),
  ];
  return versions.length === 1 ? versions[0] : undefined;
}

function observedRunningProjectHostPids(
  statuses?: HostManagedComponentStatus[],
): number[] {
  const projectHost = (statuses ?? []).find(
    (status) => status.component === "project-host",
  );
  return [
    ...new Set(
      (projectHost?.running_pids ?? []).filter(
        (pid) => Number.isInteger(pid) && pid > 0,
      ),
    ),
  ].sort((a, b) => a - b);
}

function projectHostProcessWasReplaced({
  baselinePids,
  observedPids,
}: {
  baselinePids: number[];
  observedPids: number[];
}): boolean {
  return (
    baselinePids.length > 0 &&
    observedPids.length > 0 &&
    baselinePids.every((pid) => !observedPids.includes(pid))
  );
}

function observedManagedComponentStatusFromRow(
  row: any,
): HostManagedComponentStatus[] | undefined {
  const observed = row?.metadata?.observed_components;
  return Array.isArray(observed) ? observed : undefined;
}

function managedComponentAlignmentFailures({
  statuses,
  components,
  desiredVersion,
  row,
}: {
  statuses?: HostManagedComponentStatus[];
  components: HostManagedComponentRolloutRequest["components"];
  desiredVersion?: string;
  row: any;
}): string[] {
  const normalizedDesiredVersion = normalizeObservedVersion(desiredVersion);
  const currentArtifactVersion =
    normalizeObservedVersion(observedInstalledProjectHostVersionFromRow(row)) ??
    normalizeObservedVersion(row?.metadata?.software?.project_host) ??
    normalizeObservedVersion(row?.version);
  const stagedAuxiliaryVersion =
    normalizedDesiredVersion != null &&
    currentArtifactVersion !== normalizedDesiredVersion;
  const expectedVersion = stagedAuxiliaryVersion
    ? normalizedDesiredVersion
    : (normalizeObservedVersion(
        observedInstalledProjectHostBuildIdFromRow(row),
      ) ?? normalizedDesiredVersion);
  const failures: string[] = [];
  for (const component of components) {
    const status = (statuses ?? []).find(
      (entry) => entry.component === component,
    );
    if (!status) {
      failures.push(`${component}: status missing`);
      continue;
    }
    if (!status.enabled || !status.managed) {
      continue;
    }
    if (status.runtime_state !== "running") {
      failures.push(`${component}: runtime_state=${status.runtime_state}`);
      continue;
    }
    const statusDesiredVersion = normalizeObservedVersion(
      status.desired_version,
    );
    const statusRunningVersions = [
      ...new Set(
        (status.running_versions ?? [])
          .map((version) => normalizeObservedVersion(version))
          .filter((version): version is string => version != null),
      ),
    ];
    // ACP workers drain live turns on the old process while a new active worker
    // accepts new work. That intentional overlap can outlive the rollout RPC.
    const drainingAcpReplacementIsReady =
      component === "acp-worker" &&
      status.upgrade_policy === "drain_then_replace" &&
      statusDesiredVersion != null &&
      statusRunningVersions.includes(statusDesiredVersion);
    if (
      status.version_state !== "aligned" &&
      !drainingAcpReplacementIsReady &&
      !(stagedAuxiliaryVersion && component !== "acp-worker")
    ) {
      failures.push(
        `${component}: version_state=${status.version_state}, running=${(status.running_versions ?? []).join(",") || "none"}, desired=${status.desired_version ?? "unknown"}`,
      );
      continue;
    }
    if (expectedVersion && component !== "acp-worker") {
      const desired = normalizeObservedVersion(status.desired_version);
      const running = [
        ...new Set(
          (status.running_versions ?? [])
            .map((version) => normalizeObservedVersion(version))
            .filter((version): version is string => version != null),
        ),
      ];
      if (!stagedAuxiliaryVersion && desired && desired !== expectedVersion) {
        failures.push(
          `${component}: desired=${desired}, expected=${expectedVersion}`,
        );
        continue;
      }
      if (running.length > 0 && !running.includes(expectedVersion)) {
        failures.push(
          `${component}: running=${running.join(",")}, expected=${expectedVersion}`,
        );
      }
    }
  }
  return failures;
}

function projectHostRollbackVersionFromHostAgent({
  hostAgentStatus,
  desiredVersion,
  rolloutStartedAt,
}: {
  hostAgentStatus?: HostAgentStatus;
  desiredVersion?: string;
  rolloutStartedAt: number;
}): string | undefined {
  const projectHost = hostAgentStatus?.project_host;
  const rollout = projectHost?.rollout;
  if (
    desiredVersion &&
    rollout?.phase === "rolled_back" &&
    normalizeObservedVersion(rollout.target_version) === desiredVersion &&
    timestampAtOrAfter(
      rollout.rollback_finished_at ??
        rollout.rollback_started_at ??
        rollout.started_at,
      rolloutStartedAt,
    )
  ) {
    return normalizeObservedVersion(rollout.previous_version);
  }
  const rollback = projectHost?.last_automatic_rollback;
  if (
    !desiredVersion ||
    normalizeObservedVersion(rollback?.target_version) !== desiredVersion ||
    !timestampAtOrAfter(
      rollback?.finished_at ?? rollback?.started_at,
      rolloutStartedAt,
    )
  ) {
    return undefined;
  }
  return normalizeObservedVersion(rollback?.rollback_version);
}

function timestampAtOrAfter(
  value: string | undefined,
  lowerBound: number,
): boolean {
  const timestamp = Date.parse(`${value ?? ""}`);
  return Number.isFinite(timestamp) && timestamp >= lowerBound;
}

function projectHostPendingRolloutMatches({
  hostAgentStatus,
  desiredVersion,
}: {
  hostAgentStatus?: HostAgentStatus;
  desiredVersion?: string;
}): boolean {
  const targetVersion = normalizeObservedVersion(
    hostAgentStatus?.project_host?.pending_rollout?.target_version ??
      hostAgentStatus?.project_host?.rollout?.target_version,
  );
  return !!desiredVersion && targetVersion === desiredVersion;
}

function lastKnownGoodProjectHostVersion({
  hostAgentStatus,
}: {
  hostAgentStatus?: HostAgentStatus;
}): string | undefined {
  return normalizeObservedVersion(
    hostAgentStatus?.project_host?.last_known_good_version ??
      (hostAgentStatus?.project_host?.rollout?.phase === "promoted"
        ? hostAgentStatus?.project_host?.rollout?.target_version
        : hostAgentStatus?.project_host?.rollout?.phase === "rolled_back"
          ? hostAgentStatus?.project_host?.rollout?.previous_version
          : undefined),
  );
}

function projectHostRolloutProgressUpdate({
  desiredVersion,
  observedVersion,
  hostAgentStatus,
}: {
  desiredVersion?: string;
  observedVersion?: string;
  hostAgentStatus?: HostAgentStatus;
}): HostSoftwareRolloutProgressUpdate | undefined {
  const targetVersion = normalizeObservedVersion(desiredVersion);
  if (!targetVersion) {
    return undefined;
  }
  const rollout = hostAgentStatus?.project_host?.rollout;
  if (
    rollout &&
    normalizeObservedVersion(rollout.target_version) === targetVersion
  ) {
    const previousVersion = normalizeObservedVersion(rollout.previous_version);
    const rolloutObservedVersion =
      normalizeObservedVersion(rollout.running_version) ?? observedVersion;
    switch (rollout.phase) {
      case "candidate_pending":
        return {
          rollout_phase: "project_host.candidate_pending",
          rollout_phase_label:
            "Installed on host; waiting for project-host restart",
          rollout_phase_owner: "project-host activation",
          rollout_target_version: targetVersion,
          rollout_observed_version: rolloutObservedVersion,
          rollout_previous_version: previousVersion,
          rollout_deadline_at: normalizeObservedVersion(rollout.deadline_at),
        };
      case "restart_requested":
        return {
          rollout_phase: "project_host.awaiting_restart",
          rollout_phase_label: "Waiting for host-agent to restart project-host",
          rollout_phase_owner: "project-host activation",
          rollout_target_version: targetVersion,
          rollout_observed_version: rolloutObservedVersion,
          rollout_previous_version: previousVersion,
          rollout_deadline_at: normalizeObservedVersion(rollout.deadline_at),
        };
      case "candidate_starting":
        return {
          rollout_phase: "project_host.candidate_starting",
          rollout_phase_label: "Waiting for project-host candidate to start",
          rollout_phase_owner: "project-host activation",
          rollout_target_version: targetVersion,
          rollout_observed_version: rolloutObservedVersion,
          rollout_previous_version: previousVersion,
          rollout_deadline_at: normalizeObservedVersion(rollout.deadline_at),
        };
      case "candidate_running_unhealthy":
      case "candidate_running_healthy":
        return {
          rollout_phase: "project_host.candidate_health",
          rollout_phase_label: "Candidate running; evaluating health",
          rollout_phase_owner: "project-host activation",
          rollout_target_version: targetVersion,
          rollout_observed_version: rolloutObservedVersion,
          rollout_previous_version: previousVersion,
          rollout_deadline_at: normalizeObservedVersion(rollout.deadline_at),
        };
      case "promoted":
        return {
          rollout_phase: "project_host.candidate_promoted",
          rollout_phase_label: "Candidate promoted to last known good",
          rollout_phase_owner: "project-host activation",
          rollout_target_version: targetVersion,
          rollout_observed_version: rolloutObservedVersion,
        };
      case "rollback_requested":
        return {
          rollout_phase: "project_host.rollback_requested",
          rollout_phase_label: "Rolling back to last known good",
          rollout_phase_owner: "project-host activation",
          rollout_target_version: targetVersion,
          rollout_observed_version: rolloutObservedVersion,
          rollout_previous_version: previousVersion,
          rollout_deadline_at: normalizeObservedVersion(rollout.deadline_at),
        };
      case "rolled_back":
        return {
          rollout_phase: "project_host.rolled_back",
          rollout_phase_label: "Rolled back to last known good",
          rollout_phase_owner: "project-host activation",
          rollout_target_version: targetVersion,
          rollout_observed_version: rolloutObservedVersion,
          rollout_previous_version: previousVersion,
        };
      default:
        break;
    }
  }
  const pending = hostAgentStatus?.project_host?.pending_rollout;
  const lastKnownGoodVersion = lastKnownGoodProjectHostVersion({
    hostAgentStatus,
  });
  if (
    pending &&
    normalizeObservedVersion(pending.target_version) === targetVersion
  ) {
    return {
      rollout_phase:
        observedVersion === targetVersion
          ? "project_host.candidate_health"
          : "project_host.awaiting_restart",
      rollout_phase_label:
        observedVersion === targetVersion
          ? "Candidate running; evaluating health"
          : "Waiting for host-agent to restart project-host",
      rollout_phase_owner: "project-host activation",
      rollout_target_version: targetVersion,
      rollout_observed_version: observedVersion,
      rollout_previous_version: normalizeObservedVersion(
        pending.previous_version,
      ),
      rollout_deadline_at: normalizeObservedVersion(pending.deadline_at),
    };
  }
  if (
    observedVersion === targetVersion &&
    lastKnownGoodVersion === targetVersion
  ) {
    return {
      rollout_phase: "project_host.candidate_promoted",
      rollout_phase_label: "Candidate promoted to last known good",
      rollout_phase_owner: "project-host activation",
      rollout_target_version: targetVersion,
      rollout_observed_version: observedVersion,
    };
  }
  if (observedVersion === targetVersion) {
    return {
      rollout_phase: "project_host.candidate_started",
      rollout_phase_label: "Candidate running; awaiting promotion",
      rollout_phase_owner: "project-host activation",
      rollout_target_version: targetVersion,
      rollout_observed_version: observedVersion,
    };
  }
  return {
    rollout_phase: "project_host.awaiting_restart",
    rollout_phase_label: "Installed on host; waiting for project-host restart",
    rollout_phase_owner: "project-host activation",
    rollout_target_version: targetVersion,
    rollout_observed_version: observedVersion,
  };
}

async function delay(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function resolveDesiredProjectHostVersion({
  row,
  loadEffectiveRuntimeDeployments,
}: {
  row: any;
  loadEffectiveRuntimeDeployments: (opts: {
    host_id: string;
  }) => Promise<
    Array<{ target_type: string; target: string; desired_version?: string }>
  >;
}): Promise<string | undefined> {
  const effective = await loadEffectiveRuntimeDeployments({ host_id: row.id });
  const desiredFromRuntimeDeployments = effective.find(
    (record) =>
      record.target_type === "artifact" && record.target === "project-host",
  )?.desired_version;
  return (
    (normalizeObservedVersion(desiredFromRuntimeDeployments) ??
      `${row?.metadata?.software?.project_host ?? row?.version ?? ""}`.trim()) ||
    undefined
  );
}

async function enrichManagedComponentRolloutError({
  err,
  client,
  components,
  timeoutMs = ROLLOUT_DIAGNOSTIC_TIMEOUT_MS,
}: {
  err: unknown;
  client: {
    getRuntimeLog: (opts: {
      lines?: number;
      source?: HostRuntimeLogSource;
    }) => Promise<{ source: string; lines: number; text: string }>;
  };
  components: HostManagedComponentRolloutRequest["components"];
  timeoutMs?: number;
}): Promise<Error> {
  const sections: string[] = [];
  const shown = new Set<string>();
  const deadline = Date.now() + timeoutMs;
  for (const source of uniqueRuntimeLogSourcesForComponents(components)) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    try {
      const log = await withTimeout({
        step: "diagnostics_read",
        promise: client.getRuntimeLog({
          source,
          lines: ROLLOUT_DIAGNOSTIC_LINES,
        }),
        timeoutMs: Math.min(ROLLOUT_DIAGNOSTIC_CALL_TIMEOUT_MS, remaining),
      });
      const text = trimRuntimeLogText(log.text);
      // Named by the log that the host says it read: a host that doesn't know
      // the requested one answers with its project-host log instead.
      if (!text || shown.has(log.source)) continue;
      shown.add(log.source);
      sections.push(`[${log.source}]\n${text}`);
    } catch {
      continue;
    }
  }
  const message =
    err instanceof Error ? err.message : `${err ?? "unknown rollout error"}`;
  if (!sections.length) {
    return err instanceof Error ? err : new Error(message);
  }
  const enriched = new Error(
    `${message}\n\nRecent host diagnostics:\n${sections.join("\n\n")}`,
  );
  if (err instanceof Error) {
    (enriched as Error & { cause?: Error }).cause = err;
  }
  return enriched;
}

export async function upgradeHostSoftwareInternalHelper({
  account_id,
  id,
  targets,
  base_url,
  align_runtime_stack,
  record_runtime_deployments = true,
  loadHostForStartStop,
  assertHostRunningForUpgrade,
  computeHostOperationalAvailability,
  resolveHostSoftwareBaseUrl,
  resolveReachableUpgradeBaseUrl,
  logWarn,
  reconcileCloudHostBootstrapOverSsh,
  hostControlClient,
  updateProjectHostSoftwareRecord,
  runtimeDeploymentsForUpgradeResults,
  requestedByForRuntimeDeployments,
  setProjectHostRuntimeDeployments,
  onProgress,
}: {
  account_id?: string;
  id: string;
  targets: HostSoftwareUpgradeTarget[];
  base_url?: string;
  align_runtime_stack?: boolean;
  record_runtime_deployments?: boolean;
  loadHostForStartStop: (id: string, account_id?: string) => Promise<any>;
  assertHostRunningForUpgrade: (row: any) => void;
  computeHostOperationalAvailability: (row: any) => {
    online: boolean;
    reason_unavailable?: string;
  };
  resolveHostSoftwareBaseUrl: (
    base_url?: string,
  ) => Promise<string | undefined>;
  resolveReachableUpgradeBaseUrl: (opts: {
    row: any;
    baseUrl?: string;
  }) => Promise<string | undefined>;
  logWarn: (message: string, payload: Record<string, any>) => void;
  reconcileCloudHostBootstrapOverSsh: (opts: {
    host_id: string;
    row: any;
  }) => Promise<void>;
  hostControlClient: (
    id: string,
    timeout_ms: number,
  ) => Promise<{
    conat?: {
      waitFor?: (opts?: { maxWait?: number }) => Promise<any>;
    };
    upgradeSoftware: (opts: {
      targets: DirectHostSoftwareUpgradeTarget[];
      base_url?: string;
      restart_project_host: boolean;
      retention_policy?: HostRuntimeRetentionPolicy;
    }) => Promise<HostSoftwareUpgradeResponse>;
  }>;
  updateProjectHostSoftwareRecord: (opts: {
    row: any;
    results: NonNullable<HostSoftwareUpgradeResponse["results"]>;
  }) => Promise<void>;
  runtimeDeploymentsForUpgradeResults: (
    results: HostSoftwareUpgradeResponse["results"],
    opts?: {
      alignRuntimeStack?: boolean;
      alignedProjectHostVersion?: string;
    },
  ) => any[];
  requestedByForRuntimeDeployments: (opts: {
    account_id?: string;
    row: any;
  }) => string;
  setProjectHostRuntimeDeployments: (opts: {
    scope_type: "host";
    host_id: string;
    requested_by: string;
    deployments: any[];
    replace: boolean;
  }) => Promise<any>;
  onProgress?: (
    update: HostSoftwareRolloutProgressUpdate,
  ) => Promise<void> | void;
}): Promise<HostSoftwareUpgradeResponse> {
  const HOST_UPGRADE_RPC_TIMEOUT_MS = 10 * 60 * 1000;
  const row = await loadHostForStartStop(id, account_id);
  assertHostRunningForUpgrade(row);
  const bootstrapTargets = targets.filter(
    (target) => target.artifact === "bootstrap-environment",
  );
  const directTargets = targets.filter(
    (target): target is DirectHostSoftwareUpgradeTarget =>
      target.artifact !== "bootstrap-environment",
  );
  const availability = computeHostOperationalAvailability(row);
  const requestedProjectHostUpgrade = directTargets.some(
    (target) => target.artifact === "project-host",
  );
  const supportsBootstrapFallback =
    requestedProjectHostUpgrade &&
    directTargets.every(
      (target) =>
        !target.version &&
        ((target.channel ?? "latest") as HostSoftwareChannel) === "latest",
    );
  const resolvedBaseUrl = await resolveHostSoftwareBaseUrl(base_url);
  const effectiveBaseUrl = await resolveReachableUpgradeBaseUrl({
    row,
    baseUrl: resolvedBaseUrl,
  });
  const explicitProjectHostTargetVersion = normalizeObservedVersion(
    directTargets.find((target) => target.artifact === "project-host")?.version,
  );
  if (requestedProjectHostUpgrade) {
    await onProgress?.({
      rollout_phase: "artifact.installing",
      rollout_phase_label: "Downloading/installing artifact",
      rollout_phase_owner: "artifact installation",
      rollout_target_version: explicitProjectHostTargetVersion,
    });
  }
  const installedBootstrapVersion =
    observedInstalledBootstrapVersionFromRow(row);
  const bootstrapRuntimeDeployments = await Promise.all(
    bootstrapTargets.map(async (target) => {
      const desired_version = await resolveBootstrapUpgradeVersion({
        target,
        resolvedBaseUrl,
      });
      const status = versionsMatch({
        desired: desired_version,
        installed: installedBootstrapVersion,
      })
        ? ("noop" as const)
        : ("updated" as const);
      return {
        target_type: "artifact" as const,
        target: "bootstrap-environment" as const,
        desired_version,
        status,
      };
    }),
  );
  if (!availability.online && supportsBootstrapFallback) {
    logWarn(
      "host upgrade: host heartbeat is stale; using bootstrap reconcile fallback",
      {
        host_id: id,
        targets,
        reason: availability.reason_unavailable,
      },
    );
    await reconcileCloudHostBootstrapOverSsh({ host_id: id, row });
    return { results: [] };
  }
  const client = await hostControlClient(id, HOST_UPGRADE_RPC_TIMEOUT_MS);
  let response: HostSoftwareUpgradeResponse;
  try {
    if (
      directTargets.length > 0 &&
      typeof client.conat?.waitFor === "function"
    ) {
      await onProgress?.({
        rollout_phase: "host_control.preflight",
        rollout_phase_label: "Checking project-host control service",
        rollout_phase_owner: "host-control preflight",
      });
      const preflightStarted = Date.now();
      try {
        await client.conat.waitFor({
          maxWait: HOST_UPGRADE_CONTROL_PREFLIGHT_TIMEOUT_MS,
        });
      } catch (err) {
        const elapsedMs = Date.now() - preflightStarted;
        throw new Error(
          `host-control service unavailable after ${elapsedMs}ms: ${err instanceof Error ? err.message : err}`,
        );
      }
      await onProgress?.({
        rollout_phase: "host_control.ready",
        rollout_phase_label: "Project-host control service reachable",
        rollout_phase_owner: "host-control preflight",
        rollout_elapsed_ms: Date.now() - preflightStarted,
      });
    }
    if (directTargets.length > 0) {
      // The host now downloads, checks and installs every direct target in
      // one call. Report it as its own step, so a timeout here is not
      // attributed to the preflight that just passed.
      await onProgress?.({
        rollout_phase: "artifact.host_upgrade_call",
        rollout_phase_label: "Host downloading and installing artifacts",
        rollout_phase_owner: "artifact installation",
        rollout_deadline_at: new Date(
          Date.now() + HOST_UPGRADE_RPC_TIMEOUT_MS,
        ).toISOString(),
      });
    }
    response =
      directTargets.length > 0
        ? await client.upgradeSoftware({
            targets: directTargets,
            base_url: effectiveBaseUrl,
            restart_project_host: false,
            retention_policy: await defaultHostRuntimeRetentionPolicy(),
          })
        : { results: [] };
  } catch (err) {
    if (!supportsBootstrapFallback) {
      throw err;
    }
    logWarn("host upgrade: host control upgrade failed; retry via ssh", {
      host_id: id,
      targets,
      err: `${err}`,
    });
    await reconcileCloudHostBootstrapOverSsh({ host_id: id, row });
    return { results: [] };
  }
  const results = [
    ...(response.results ?? []),
    ...bootstrapRuntimeDeployments.map((deployment) => ({
      artifact: deployment.target,
      version: deployment.desired_version,
      status: deployment.status,
    })),
  ];
  const updatedResults = results.filter(
    (result) => result.status === "updated",
  );
  if (updatedResults.length) {
    await updateProjectHostSoftwareRecord({ row, results: updatedResults });
  }
  const explicitProjectHostTarget = targets.find(
    (target) =>
      target.artifact === "project-host" &&
      `${target.version ?? ""}`.trim().length > 0,
  );
  const refreshedRowForProjectHostVersion =
    align_runtime_stack && requestedProjectHostUpgrade
      ? explicitProjectHostTarget == null || results.length > 0
        ? await loadHostForStartStop(id, account_id)
        : row
      : undefined;
  const alignedProjectHostVersion =
    `${explicitProjectHostTarget?.version ?? ""}`.trim() ||
    installedProjectHostArtifactVersion(refreshedRowForProjectHostVersion);
  const runtimeDeployments = runtimeDeploymentsForUpgradeResults(results, {
    alignRuntimeStack: align_runtime_stack,
    alignedProjectHostVersion,
  });
  const hasAlignedProjectHostRuntimeTargets = runtimeDeployments.some(
    (deployment) =>
      deployment.target_type === "component" &&
      deployment.target === "project-host",
  );
  if (
    align_runtime_stack &&
    requestedProjectHostUpgrade &&
    !hasAlignedProjectHostRuntimeTargets
  ) {
    const desiredProjectHostVersion =
      alignedProjectHostVersion ||
      installedProjectHostArtifactVersion(
        refreshedRowForProjectHostVersion ?? row,
      );
    runtimeDeployments.push(
      ...runtimeDeploymentsForAlignedProjectHostVersion({
        version: desiredProjectHostVersion,
        rolloutReason: "project_host_align_runtime_stack",
      }),
    );
  }
  if (record_runtime_deployments && runtimeDeployments.length) {
    await setProjectHostRuntimeDeployments({
      scope_type: "host",
      host_id: row.id,
      requested_by: requestedByForRuntimeDeployments({ account_id, row }),
      deployments: runtimeDeployments,
      replace: false,
    });
  }
  if (
    bootstrapRuntimeDeployments.some(
      (deployment) => deployment.status === "updated",
    )
  ) {
    await reconcileCloudHostBootstrapOverSsh({ host_id: id, row });
  }
  return { results };
}

export async function rolloutHostManagedComponentsInternalHelper({
  account_id,
  id,
  components,
  desired_version,
  reason,
  record_runtime_deployments = true,
  loadHostForStartStop,
  assertHostRunningForUpgrade,
  hostControlClient,
  waitForHostHeartbeatAfter,
  installedProjectHostArtifactVersion,
  resolveHostSoftwareBaseUrl,
  resolveReachableUpgradeBaseUrl,
  updateProjectHostSoftwareRecord,
  recordProjectHostLocalRollbackInternal,
  project_host_local_rollback_error_code,
  setLastKnownGoodArtifactVersionInternal,
  runtimeDeploymentsForComponentRollout,
  requestedByForRuntimeDeployments,
  setProjectHostRuntimeDeployments,
  loadEffectiveRuntimeDeployments,
  base_url,
  projectHostRolloutSettleTimeoutMs = PROJECT_HOST_ROLLOUT_SETTLE_TIMEOUT_MS,
  projectHostRolloutPollMs = PROJECT_HOST_ROLLOUT_POLL_MS,
  projectHostRolloutMinObservationMs = PROJECT_HOST_ROLLOUT_MIN_OBSERVATION_MS,
  managedComponentRolloutRpcTimeoutMs = MANAGED_COMPONENT_ROLLOUT_RPC_TIMEOUT_MS,
  hostControlClientTimeoutMs = HOST_CONTROL_CLIENT_TIMEOUT_MS,
  rolloutDiagnosticTimeoutMs = ROLLOUT_DIAGNOSTIC_TIMEOUT_MS,
  managedComponentVerifyMinCallBudgetMs,
  onProgress,
}: {
  account_id?: string;
  id: string;
  components: HostManagedComponentRolloutRequest["components"];
  desired_version?: string;
  reason?: string;
  record_runtime_deployments?: boolean;
  loadHostForStartStop: (id: string, account_id?: string) => Promise<any>;
  assertHostRunningForUpgrade: (row: any) => void;
  hostControlClient: (
    id: string,
    timeout_ms: number,
  ) => Promise<{
    getRuntimeLog: (opts: {
      lines?: number;
      source?: HostRuntimeLogSource;
    }) => Promise<{ source: string; lines: number; text: string }>;
    rolloutManagedComponents: (opts: {
      components: HostManagedComponentRolloutRequest["components"];
      reason?: string;
      desired_version?: string;
    }) => Promise<HostManagedComponentRolloutResponse>;
    upgradeSoftware?: (opts: {
      targets: Array<{ artifact: "project-host"; version: string }>;
      base_url?: string;
      restart_project_host: boolean;
      activate_project_host?: boolean;
      retention_policy?: HostRuntimeRetentionPolicy;
    }) => Promise<HostSoftwareUpgradeResponse>;
    stageProjectHostArtifact?: (opts: {
      version: string;
      base_url?: string;
      retention_policy?: HostRuntimeRetentionPolicy;
    }) => Promise<HostSoftwareUpgradeResponse>;
    getManagedComponentStatus?: () => Promise<HostManagedComponentStatus[]>;
    getHostAgentStatus?: () => Promise<HostAgentStatus>;
  }>;
  waitForHostHeartbeatAfter: (opts: {
    host_id: string;
    since: number;
  }) => Promise<void>;
  installedProjectHostArtifactVersion: (row: any) => string | undefined;
  resolveHostSoftwareBaseUrl?: (
    base_url?: string,
  ) => Promise<string | undefined>;
  resolveReachableUpgradeBaseUrl?: (opts: {
    row: any;
    baseUrl?: string;
  }) => Promise<string | undefined>;
  updateProjectHostSoftwareRecord?: (opts: {
    row: any;
    results: NonNullable<HostSoftwareUpgradeResponse["results"]>;
  }) => Promise<void>;
  recordProjectHostLocalRollbackInternal: (opts: {
    account_id?: string;
    id: string;
    version: string;
    reason?: string;
  }) => Promise<{
    host_id: string;
    rollback_version: string;
    source: "host-agent";
  }>;
  project_host_local_rollback_error_code: string;
  setLastKnownGoodArtifactVersionInternal: (opts: {
    host_id: string;
    row: any;
    artifact: "project-host";
    version?: string;
  }) => Promise<void>;
  runtimeDeploymentsForComponentRollout: (opts: {
    components: HostManagedComponentRolloutRequest["components"];
    desired_version?: string;
    reason?: string;
  }) => any[];
  requestedByForRuntimeDeployments: (opts: {
    account_id?: string;
    row: any;
  }) => string;
  setProjectHostRuntimeDeployments: (opts: {
    scope_type: "host";
    host_id: string;
    requested_by: string;
    deployments: any[];
    replace: false;
  }) => Promise<any>;
  loadEffectiveRuntimeDeployments: (opts: {
    host_id: string;
  }) => Promise<
    Array<{ target_type: string; target: string; desired_version?: string }>
  >;
  base_url?: string;
  projectHostRolloutSettleTimeoutMs?: number;
  projectHostRolloutPollMs?: number;
  projectHostRolloutMinObservationMs?: number;
  managedComponentRolloutRpcTimeoutMs?: number;
  hostControlClientTimeoutMs?: number;
  rolloutDiagnosticTimeoutMs?: number;
  // The smallest budget a verification call is started with. Default:
  // min(MANAGED_COMPONENT_VERIFY_MIN_CALL_BUDGET_MS, verify window / 4).
  managedComponentVerifyMinCallBudgetMs?: number;
  onProgress?: (
    update: HostSoftwareRolloutProgressUpdate,
  ) => Promise<void> | void;
}): Promise<HostManagedComponentRolloutResponse> {
  let row = await loadHostForStartStop(id, account_id);
  assertHostRunningForUpgrade(row);
  const requestedProjectHostRollout = components.includes("project-host");
  const client = await withTimeout({
    step: "host_control_connect",
    promise: hostControlClient(id, 60_000),
    timeoutMs: hostControlClientTimeoutMs,
  });
  const desiredProjectHostVersion =
    normalizeObservedVersion(desired_version) ??
    (await resolveDesiredProjectHostVersion({
      row,
      loadEffectiveRuntimeDeployments,
    }));
  const installedProjectHostVersion = installedProjectHostArtifactVersion(row);
  const requiresProjectHostProcessReplacement =
    requestedProjectHostRollout &&
    desiredProjectHostVersion != null &&
    installedProjectHostVersion === desiredProjectHostVersion;
  const hostAgentOwnsProjectHostTransition =
    requestedProjectHostRollout &&
    desiredProjectHostVersion != null &&
    installedProjectHostVersion !== desiredProjectHostVersion;
  if (
    desiredProjectHostVersion &&
    installedProjectHostVersion !== desiredProjectHostVersion
  ) {
    if (
      requestedProjectHostRollout
        ? typeof client.upgradeSoftware !== "function"
        : typeof client.stageProjectHostArtifact !== "function"
    ) {
      throw new Error(
        `cannot roll out project-host components to ${desiredProjectHostVersion}; host control client does not support ${requestedProjectHostRollout ? "software upgrade" : "safe component artifact staging"}`,
      );
    }
    if (
      !resolveHostSoftwareBaseUrl ||
      !resolveReachableUpgradeBaseUrl ||
      !updateProjectHostSoftwareRecord
    ) {
      throw new Error(
        `cannot roll out project-host components to ${desiredProjectHostVersion}; artifact upgrade support is not configured`,
      );
    }
    await onProgress?.({
      rollout_phase: "artifact.installing",
      rollout_phase_label: "Downloading/installing project-host artifact",
      rollout_phase_owner: "artifact installation",
      rollout_target_version: desiredProjectHostVersion,
      rollout_previous_version: installedProjectHostVersion,
    });
    const resolvedBaseUrl = await resolveHostSoftwareBaseUrl(base_url);
    const effectiveBaseUrl = await resolveReachableUpgradeBaseUrl({
      row,
      baseUrl: resolvedBaseUrl,
    });
    const retentionPolicy = await defaultHostRuntimeRetentionPolicy();
    const upgrade = requestedProjectHostRollout
      ? await client.upgradeSoftware!({
          targets: [
            {
              artifact: "project-host",
              version: desiredProjectHostVersion,
            },
          ],
          base_url: effectiveBaseUrl,
          restart_project_host: false,
          activate_project_host: true,
          retention_policy: retentionPolicy,
        })
      : await client.stageProjectHostArtifact!({
          version: desiredProjectHostVersion,
          base_url: effectiveBaseUrl,
          retention_policy: retentionPolicy,
        });
    const upgradeResults = (upgrade.results ?? []).filter(
      (result) => result.status === "updated",
    );
    if (upgradeResults.length > 0) {
      await updateProjectHostSoftwareRecord({
        row,
        results: upgradeResults,
      });
      row = await loadHostForStartStop(id, account_id);
    }
  }
  const directlyRolledOutComponents = hostAgentOwnsProjectHostTransition
    ? components.filter((component) => component !== "project-host")
    : components;
  const hostAgentResults: HostManagedComponentRolloutResult[] =
    hostAgentOwnsProjectHostTransition
      ? [
          {
            component: "project-host",
            action: "restart_scheduled",
            message:
              "activated project-host candidate; host agent owns the version transition",
          },
        ]
      : [];
  let baselineProjectHostPids: number[] = [];
  if (requiresProjectHostProcessReplacement) {
    if (typeof client.getManagedComponentStatus !== "function") {
      throw new Error(
        "cannot verify project-host process replacement; host control client does not support managed component status",
      );
    }
    baselineProjectHostPids = observedRunningProjectHostPids(
      await withTimeout({
        step: "status_read",
        promise: client.getManagedComponentStatus(),
        timeoutMs: managedComponentRolloutRpcTimeoutMs,
      }),
    );
    if (baselineProjectHostPids.length === 0) {
      throw new Error(
        "cannot verify project-host process replacement; no running project-host pid was reported before rollout",
      );
    }
  }
  const rolloutStartedAt = Date.now();
  let response: HostManagedComponentRolloutResponse;
  let rolloutRequestError: unknown;
  if (directlyRolledOutComponents.length === 0) {
    response = { results: hostAgentResults };
  } else {
    try {
      const directResponse = await withTimeout({
        step: "rollout_request_ack",
        promise: client.rolloutManagedComponents({
          components: directlyRolledOutComponents,
          reason,
          desired_version: desiredProjectHostVersion,
        }),
        timeoutMs: managedComponentRolloutRpcTimeoutMs,
      });
      response = {
        results: [...hostAgentResults, ...(directResponse.results ?? [])],
      };
    } catch (err) {
      rolloutRequestError = err;
      const timedOut = err instanceof ManagedComponentRolloutRpcTimeoutError;
      await onProgress?.({
        rollout_phase: timedOut
          ? "managed_components.rpc_timeout"
          : "managed_components.rpc_interrupted",
        rollout_phase_label: timedOut
          ? "Managed component rollout request timed out; verifying host state"
          : "Managed component rollout request was interrupted; verifying host state",
        rollout_phase_owner: "managed component alignment",
        rollout_target_version: desiredProjectHostVersion,
      });
      const assumed = assumedManagedComponentRolloutResponse(
        directlyRolledOutComponents,
      );
      response = {
        results: [...hostAgentResults, ...assumed.results],
      };
    }
  }
  let refreshedRow = row;
  if (requestedProjectHostRollout) {
    const baselineSeen = row?.last_seen
      ? new Date(row.last_seen as any).getTime()
      : 0;
    const since = Math.max(baselineSeen, rolloutStartedAt);
    await waitForHostHeartbeatAfter({ host_id: id, since });
    try {
      refreshedRow = await withTimeout({
        step: "row_load",
        promise: loadHostForStartStop(id, account_id),
        timeoutMs: hostControlClientTimeoutMs,
      });
    } catch {
      // Keep the row from before the restart; observations below decide.
    }
  }
  const desiredVersion = desiredProjectHostVersion;
  let observedProjectHostVersion: string | undefined;
  let observedProjectHostPids: number[] = [];
  let fallbackProjectHostVersion: string | undefined;
  let projectHostRollbackVersion: string | undefined;
  let pendingProjectHostRollout = false;
  // deadline: the caller's loop deadline (ms since epoch), if any.
  const refreshProjectHostObservation = async (deadline?: number) => {
    const capped = (ms: number) =>
      deadline == null ? ms : Math.max(1, Math.min(ms, deadline - Date.now()));
    let statusClient:
      | Awaited<ReturnType<typeof hostControlClient>>
      | undefined = undefined;
    let runningVersion: string | undefined;
    let hostAgentStatus: HostAgentStatus | undefined;
    observedProjectHostPids = [];
    try {
      statusClient = await withTimeout({
        step: "host_control_connect",
        promise: hostControlClient(id, 30_000),
        timeoutMs: capped(hostControlClientTimeoutMs),
      });
      if (typeof statusClient.getManagedComponentStatus === "function") {
        const statuses = await withTimeout({
          step: "status_read",
          promise: statusClient.getManagedComponentStatus(),
          timeoutMs: capped(managedComponentRolloutRpcTimeoutMs),
        });
        runningVersion = observedRunningProjectHostVersion(statuses);
        observedProjectHostPids = observedRunningProjectHostPids(statuses);
      }
      if (typeof statusClient.getHostAgentStatus === "function") {
        hostAgentStatus = await withTimeout({
          step: "status_read",
          promise: statusClient.getHostAgentStatus(),
          timeoutMs: capped(managedComponentRolloutRpcTimeoutMs),
        });
      }
    } catch {
      // The host control RPC can still be coming back after project-host
      // restart; fall back to bootstrap/runtime observations in that case.
      const statuses = observedManagedComponentStatusFromRow(refreshedRow);
      runningVersion = observedRunningProjectHostVersion(statuses);
      observedProjectHostPids = observedRunningProjectHostPids(statuses);
    }
    observedProjectHostVersion = normalizeObservedProjectHostRolloutVersion({
      row: refreshedRow,
      desiredVersion,
      observedVersion:
        runningVersion ??
        observedInstalledProjectHostVersionFromRow(refreshedRow),
    });
    fallbackProjectHostVersion = normalizeObservedProjectHostRolloutVersion({
      row: refreshedRow,
      desiredVersion,
      observedVersion: installedProjectHostArtifactVersion(refreshedRow),
    });
    projectHostRollbackVersion = projectHostRollbackVersionFromHostAgent({
      hostAgentStatus,
      desiredVersion,
      rolloutStartedAt,
    });
    pendingProjectHostRollout = projectHostPendingRolloutMatches({
      hostAgentStatus,
      desiredVersion,
    });
    if (requestedProjectHostRollout) {
      const progress = projectHostRolloutProgressUpdate({
        desiredVersion,
        observedVersion:
          observedProjectHostVersion ?? fallbackProjectHostVersion,
        hostAgentStatus,
      });
      if (progress) {
        await onProgress?.(progress);
      }
    }
  };
  if (requestedProjectHostRollout) {
    await onProgress?.({
      rollout_phase: "project_host.awaiting_heartbeat",
      rollout_phase_label:
        "Waiting for host to return after project-host restart",
      rollout_phase_owner: "project-host activation",
      rollout_target_version: desiredVersion,
    });
  } else if (components.length > 0) {
    await onProgress?.({
      rollout_phase: "managed_components.aligning",
      rollout_phase_label: "Rolling out managed components",
      rollout_phase_owner: "managed component alignment",
    });
  }
  await refreshProjectHostObservation();
  if (requestedProjectHostRollout && desiredVersion) {
    const settleStartedAt = Date.now();
    // As in verification below: every step is bounded by the settle window.
    const settleDeadline = settleStartedAt + projectHostRolloutSettleTimeoutMs;
    const settleRemainingMs = () => Math.max(1, settleDeadline - Date.now());
    let replacementObserved = projectHostProcessWasReplaced({
      baselinePids: baselineProjectHostPids,
      observedPids: observedProjectHostPids,
    });
    while (
      projectHostRollbackVersion == null &&
      ((requiresProjectHostProcessReplacement && !replacementObserved) ||
        observedProjectHostVersion !== desiredVersion) &&
      Date.now() - settleStartedAt < projectHostRolloutSettleTimeoutMs
    ) {
      const settleElapsedMs = Date.now() - settleStartedAt;
      if (
        (!requiresProjectHostProcessReplacement || replacementObserved) &&
        settleElapsedMs >= projectHostRolloutMinObservationMs &&
        !pendingProjectHostRollout &&
        observedProjectHostVersion &&
        observedProjectHostVersion !== desiredVersion &&
        fallbackProjectHostVersion !== desiredVersion
      ) {
        break;
      }
      await delay(Math.min(projectHostRolloutPollMs, settleRemainingMs()));
      try {
        refreshedRow = await withTimeout({
          step: "row_load",
          promise: loadHostForStartStop(id, account_id),
          timeoutMs: Math.min(hostControlClientTimeoutMs, settleRemainingMs()),
        });
      } catch {
        // Keep the last row; the observation below still reads the host.
      }
      // Always take this observation (as before): past the deadline its calls
      // are capped to the minimum, and the loop condition then ends the loop.
      await refreshProjectHostObservation(settleDeadline);
      replacementObserved = projectHostProcessWasReplaced({
        baselinePids: baselineProjectHostPids,
        observedPids: observedProjectHostPids,
      });
    }
    if (projectHostRollbackVersion) {
      const automaticRollback = await recordProjectHostLocalRollbackInternal({
        account_id,
        id,
        version: projectHostRollbackVersion,
        reason: "automatic_project_host_local_rollback",
      });
      const err = Object.assign(
        new Error(
          `project-host rollout converged to ${projectHostRollbackVersion} instead of desired ${desiredVersion}`,
        ),
        {
          code: project_host_local_rollback_error_code,
          automaticRollback,
        },
      );
      throw err;
    }
    if (requiresProjectHostProcessReplacement && !replacementObserved) {
      throw new Error(
        `project-host rollout did not replace the running process; baseline pids=${baselineProjectHostPids.join(",")}, observed pids=${observedProjectHostPids.join(",") || "none"}`,
      );
    }
    if (
      observedProjectHostVersion &&
      observedProjectHostVersion !== desiredVersion
    ) {
      throw new Error(
        `project-host rollout did not converge to desired ${desiredVersion}; observed ${observedProjectHostVersion}`,
      );
    }
    await setLastKnownGoodArtifactVersionInternal({
      host_id: refreshedRow.id,
      row: refreshedRow,
      artifact: "project-host",
      version:
        observedProjectHostVersion ??
        fallbackProjectHostVersion ??
        desiredVersion,
    });
    await onProgress?.({
      rollout_phase: "project_host.candidate_promoted",
      rollout_phase_label: "Candidate promoted to last known good",
      rollout_phase_owner: "project-host activation",
      rollout_target_version: desiredVersion,
      rollout_observed_version:
        observedProjectHostVersion ?? fallbackProjectHostVersion,
    });
  }
  const componentsRequiringManagedStatusVerification = components.filter(
    (component) => component !== "project-host",
  );
  if (componentsRequiringManagedStatusVerification.length > 0) {
    await onProgress?.({
      rollout_phase: "managed_components.verifying",
      rollout_phase_label: "Verifying managed component alignment",
      rollout_phase_owner: "managed component alignment",
      rollout_target_version: desiredVersion,
    });
    const verifyStartedAt = Date.now();
    // Every step below is bounded by what is left of the settle window. One
    // call that never returned (a host-control client right after the
    // project-host restart) left an upgrade "verifying" for 50 minutes.
    const remainingMs = () =>
      verifyStartedAt + projectHostRolloutSettleTimeoutMs - Date.now();
    // Never start a call with less than this left: a call with a 1 ms budget
    // always times out, and its timeout used to replace the real error.
    const minCallBudgetMs = Math.max(
      1,
      managedComponentVerifyMinCallBudgetMs ??
        Math.min(
          MANAGED_COMPONENT_VERIFY_MIN_CALL_BUDGET_MS,
          Math.floor(projectHostRolloutSettleTimeoutMs / 4),
        ),
    );
    const callBudgetMs = (capMs: number) => {
      const remaining = remainingMs();
      if (remaining < minCallBudgetMs) {
        throw new ManagedComponentVerifyBudgetExhausted();
      }
      return Math.min(capMs, remaining);
    };
    let lastFailures: string[] = [];
    // The failures seen by the last status read that completed, if any.
    let lastObservedFailures: string[] | undefined;
    // The error of the last try (undefined when the last try completed), and
    // the first error of each kind, so a later timeout never hides it.
    let lastError: unknown;
    let verifiedFromRow = false;
    const firstErrors = new Map<string, unknown>();
    const noteError = (err: unknown) => {
      const code = rolloutWaitErrorCode(err);
      if (!firstErrors.has(code)) firstErrors.set(code, err);
    };
    while (remainingMs() >= minCallBudgetMs) {
      try {
        const statusClient = await withTimeout({
          step: "host_control_connect",
          promise: hostControlClient(id, 30_000),
          timeoutMs: callBudgetMs(hostControlClientTimeoutMs),
        });
        if (typeof statusClient.getManagedComponentStatus !== "function") {
          throw new Error(
            "host control client does not support managed component status",
          );
        }
        const statuses = await withTimeout({
          step: "status_read",
          promise: statusClient.getManagedComponentStatus(),
          timeoutMs: callBudgetMs(managedComponentRolloutRpcTimeoutMs),
        });
        lastFailures = managedComponentAlignmentFailures({
          statuses,
          components: componentsRequiringManagedStatusVerification,
          desiredVersion,
          row: refreshedRow,
        });
        lastObservedFailures = lastFailures;
        lastError = undefined;
        if (lastFailures.length === 0) {
          break;
        }
      } catch (err) {
        if (err instanceof ManagedComponentVerifyBudgetExhausted) {
          // Not an observation and not a host error: the window is spent.
          break;
        }
        lastError = err;
        noteError(err);
        const observedStatuses =
          observedManagedComponentStatusFromRow(refreshedRow);
        lastFailures = observedStatuses
          ? managedComponentAlignmentFailures({
              statuses: observedStatuses,
              components: componentsRequiringManagedStatusVerification,
              desiredVersion,
              row: refreshedRow,
            })
          : [];
        if (observedStatuses && lastFailures.length === 0) {
          lastError = undefined;
          verifiedFromRow = true;
          break;
        }
      }
      if (remainingMs() < minCallBudgetMs) {
        break;
      }
      await delay(
        Math.min(projectHostRolloutPollMs, Math.max(0, remainingMs())),
      );
      try {
        refreshedRow = await withTimeout({
          step: "row_load",
          promise: loadHostForStartStop(id, account_id),
          timeoutMs: callBudgetMs(hostControlClientTimeoutMs),
        });
      } catch (err) {
        if (err instanceof ManagedComponentVerifyBudgetExhausted) {
          break;
        }
        // Keep the last row; the next status read decides.
        lastError ??= err;
        noteError(err);
      }
    }
    if (lastError == null && lastObservedFailures == null && !verifiedFromRow) {
      // No status read completed and no call failed: the window was spent
      // before any read could start.
      lastError = new Error(
        `no host status read completed within ${projectHostRolloutSettleTimeoutMs}ms`,
      );
      noteError(lastError);
    }
    if (lastError != null) {
      const summary = managedComponentVerifyErrorSummary({
        firstErrors,
        lastError,
        lastObservedFailures,
      });
      const err = new Error(
        `managed component alignment could not be verified: ${summary}`,
      );
      throw rolloutRequestError == null
        ? err
        : await enrichManagedComponentRolloutError({
            err: new Error(
              `${err.message}; rollout request error: ${rolloutRequestError instanceof Error ? rolloutRequestError.message : rolloutRequestError}`,
            ),
            client,
            components,
            timeoutMs: rolloutDiagnosticTimeoutMs,
          });
    }
    if (lastFailures.length > 0) {
      // A later completed read clears lastError, but the errors seen before
      // it are still part of the evidence: report them beside the drift.
      const earlier =
        firstErrors.size > 0
          ? "; errors during verification: " +
            managedComponentVerifyErrorSummary({
              firstErrors,
              lastError: undefined,
            })
          : "";
      const err = new Error(
        `managed component rollout did not converge: ${lastFailures.join("; ")}${earlier}`,
      );
      throw rolloutRequestError == null
        ? err
        : await enrichManagedComponentRolloutError({
            err: new Error(
              `${err.message}; rollout request error: ${rolloutRequestError instanceof Error ? rolloutRequestError.message : rolloutRequestError}`,
            ),
            client,
            components,
            timeoutMs: rolloutDiagnosticTimeoutMs,
          });
    }
    await onProgress?.({
      rollout_phase: "managed_components.aligned",
      rollout_phase_label: "Managed components aligned",
      rollout_phase_owner: "managed component alignment",
      rollout_target_version: desiredVersion,
    });
  }
  const runtimeDeployments = runtimeDeploymentsForComponentRollout({
    components,
    desired_version: desiredVersion,
    reason,
  });
  if (record_runtime_deployments && runtimeDeployments.length) {
    await setProjectHostRuntimeDeployments({
      scope_type: "host",
      host_id: row.id,
      requested_by: requestedByForRuntimeDeployments({ account_id, row }),
      deployments: runtimeDeployments,
      replace: false,
    });
  }
  return response;
}

export const __test__ = {
  managedComponentAlignmentFailures,
  managedComponentVerifyErrorSummary,
};
