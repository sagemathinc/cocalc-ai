import { spawnSync } from "node:child_process";
import { Command } from "commander";
import type {
  HostBootstrapReconcileScope,
  HostRuntimeDeploymentStatus,
} from "@cocalc/conat/hub/api/hosts";
import {
  classifyAcpWorkerVersions,
  describeAcpWorkerVersions,
  acpWorkerDrainingNote,
  type AcpWorkerVersionClassification,
} from "@cocalc/conat/project-host/acp-worker-versions";
import {
  HOST_RUNTIME_LOG_SOURCES,
  type HostRuntimeLogSource,
} from "@cocalc/conat/project-host/api";
import { humanSize } from "@cocalc/util/misc";

import { isValidUUID } from "@cocalc/util/misc";

import { printArrayTable } from "../core/cli-output";
import {
  isAdminViewNotAuthorizedError,
  type ResolvedHostTarget,
} from "../core/project-resolve";
import { registerHostBootstrapUpdateCommand } from "./host-bootstrap-update";
import { registerHostExamCommands } from "./host-exam";

// Shared help text: what --wait means for acp-worker (drain_then_replace).
const ACP_WORKER_WAIT_HELP = `acp-worker uses drain_then_replace. A rollout asks the active worker to
drain and starts a replacement from the current project-host bundle; the
old worker keeps running, with no time limit, until it has no active work
left. Seeing the new acp-worker version plus one or more older ones
afterwards is the normal state, not a failure.

A successful \`--wait\` means the desired acp-worker version is running;
older workers may still be draining, and \`--wait\` never waits for them.
If the active worker cannot be drained yet (an acp-worker from an older
build can refuse while it owns an active turn or background command), the
rollout is deferred: no replacement starts, the old worker stays active, and
\`--wait\` can finish unsuccessfully because acp-worker did not converge.
The worker supervisor does not retry a deferred rollout on its own; run the
rollout again, or \`cocalc host deploy reconcile\`, once that work is done.

Check \`acp_worker.done\` from \`cocalc host deploy status\`: \`done\` means the
desired version is running (state \`ok\`, or \`draining\` while older workers
finish); state \`missing\` means the old worker is still the active one. A
successful \`--wait\` that touched acp-worker normally also prints
\`acp_worker\` / \`acp_worker_rollout\`, read from a follow-up status request;
if that read fails they are omitted and the command still succeeds.`;

const HOST_BOOTSTRAP_LIFECYCLE_ABSENT_REASON =
  "the host row has no bootstrap lifecycle";

type HostRuntimeLogRow = {
  host_id: string;
  source: string;
  lines: number;
  text: string;
  requested_source?: HostRuntimeLogSource;
  error?: string;
};
type HostRuntimeLogsRow = {
  host_id: string;
  name?: string | null;
  lines: number;
  requested_sources: HostRuntimeLogSource[];
  logs: HostRuntimeLogRow[];
};
type HostSoftwareVersionRow = any;
type HostRow = any;
type HostSshAuthorizedKeysRow = any;
type HostMachine = any;
type HostSoftwareChannel = any;

const MANAGED_COMPONENT_KINDS = [
  "project-host",
  "conat-router",
  "conat-persist",
  "acp-worker",
] as const;
const PROJECT_HOST_RUNTIME_STACK_COMPONENTS = new Set<string>(
  MANAGED_COMPONENT_KINDS,
);

const HOST_PROJECT_STATE_FILTERS = [
  "all",
  "running",
  "stopped",
  "unprovisioned",
] as const;

const DEFAULT_COMPONENT_ARTIFACT = "project-host";
const HOST_DEPLOY_HISTORY_KINDS = new Set([
  "host-upgrade-software",
  "host-reconcile-software",
  "host-reconcile-runtime-deployments",
  "host-rollback-runtime-deployments",
  "host-rollout-managed-components",
]);
const HOST_RUNTIME_LOG_SOURCES_SET = new Set<string>(HOST_RUNTIME_LOG_SOURCES);
const HOST_CREATE_FUNDING_MODES = new Set([
  "account-prepaid",
  "account-postpaid",
  "site-funded",
]);
const HOST_SHARED_SCRATCH_DISK_TYPES = new Set([
  "ssd",
  "balanced",
  "ssd_io_m3",
]);
const NEBIUS_DISK_INCREMENT_GB = 93;
const HOST_SHARED_SCRATCH_RPC_TIMEOUT_MS = 120_000;

export function desiredManagedComponentRestartVersion({
  status,
  components,
}: {
  status: Pick<HostRuntimeDeploymentStatus, "effective">;
  components: readonly string[];
}): string {
  const artifactFallback = status.effective.find(
    (record) =>
      record.target_type === "artifact" && record.target === "project-host",
  )?.desired_version;
  const versions = new Set<string>();
  for (const component of components) {
    const desired =
      status.effective.find(
        (record) =>
          record.target_type === "component" && record.target === component,
      )?.desired_version ?? artifactFallback;
    const version = `${desired ?? ""}`.trim();
    if (!version) {
      throw new Error(
        `no effective desired version is configured for ${component}`,
      );
    }
    versions.add(version);
  }
  if (versions.size !== 1) {
    throw new Error(
      `selected components target different versions (${[...versions].join(", ")}); restart them separately`,
    );
  }
  return [...versions][0];
}

function parseBootstrapReconcileScope(
  value: string | undefined,
): HostBootstrapReconcileScope | undefined {
  if (value == null) return undefined;
  if (value === "full" || value === "helpers" || value === "environment") {
    return value;
  }
  throw new Error("--bootstrap-scope must be full, helpers, or environment");
}

/**
 * The status to show for a host. A cloud host whose VM is gone keeps status
 * "off" with no provider instance; the web UI shows it as not provisioned,
 * and so does this (as "deprovisioned", the status such a host would have).
 */
import { hostDisplayStatus } from "@cocalc/util/host-display-status";
export { hostDisplayStatus };

export function assertHostRehomeConfirmed({
  host_id,
  dest_bay_id,
  yes,
  unsafeRehome,
}: {
  host_id: string;
  dest_bay_id: string;
  yes?: boolean;
  unsafeRehome?: boolean;
}): void {
  if (!yes) {
    throw new Error(
      `refusing to rehome host '${host_id}' to bay '${dest_bay_id}' without --yes`,
    );
  }
  if (!unsafeRehome) {
    throw new Error(
      `host rehome is an exceptional unsafe operation; pass --unsafe-rehome only after auditing host-owned data portability`,
    );
  }
}

export type HostCommandDeps = {
  withContext: any;
  listHosts: any;
  resolveHost: any;
  resolveHostTarget: any;
  normalizeHostProviderValue: any;
  summarizeHostCatalogEntries: any;
  emitProjectFileCatHumanContent: any;
  parseHostSoftwareArtifactsOption: any;
  parseHostSoftwareChannelsOption: any;
  waitForLro: any;
  ensureSyncKeyPair: any;
  resolveHostSshEndpoint: any;
  expandUserPath: any;
  parseHostMachineJson: any;
  parseOptionalPositiveInteger: any;
  inferRegionFromZone: any;
  HOST_CREATE_DISK_TYPES: any;
  HOST_CREATE_STORAGE_MODES: any;
  waitForHostCreateReady: any;
  resolveProject: any;
  /** With an API key (--api-key-file or --api-key), `host list` runs over
   * HTTP only, for a host monitoring key; returns false when there is no
   * key, so the session path runs. */
  hostListWithApiKey?: (
    command: Command,
    opts: Record<string, unknown>,
  ) => Promise<boolean>;
};

function formatHostCreateProgressLine(update: {
  host: { id: string };
  status: string;
  hasHeartbeat: boolean;
  bootstrapStatus?: string;
  bootstrapMessage?: string;
}): string {
  const parts = [
    `host ${update.host.id}`,
    `status=${update.status || "unknown"}`,
    `heartbeat=${update.hasHeartbeat ? "ready" : "pending"}`,
  ];
  if (update.bootstrapStatus) {
    parts.push(`bootstrap=${update.bootstrapStatus}`);
  }
  let line = parts.join(" ");
  if (update.bootstrapMessage) {
    line += `: ${update.bootstrapMessage}`;
  }
  return line;
}

function formatBootstrapTimeoutDetail(host: {
  bootstrap?: {
    status?: string | null;
    message?: string | null;
  } | null;
}): string {
  const bootstrapStatus = `${host.bootstrap?.status ?? ""}`.trim();
  const bootstrapMessage = `${host.bootstrap?.message ?? ""}`.trim();
  if (!bootstrapStatus && !bootstrapMessage) {
    return "";
  }
  return ` bootstrap=${bootstrapStatus || "unknown"}${bootstrapMessage ? ` bootstrap_message=${JSON.stringify(bootstrapMessage)}` : ""}`;
}

function createHostProgressReporter(ctx: {
  globals: { json?: boolean; output?: string };
}) {
  if (ctx.globals.json || ctx.globals.output === "json") {
    return undefined;
  }
  let lastProgressLine = "";
  return (update: Parameters<typeof formatHostCreateProgressLine>[0]) => {
    const line = formatHostCreateProgressLine(update);
    if (line === lastProgressLine) return;
    lastProgressLine = line;
    process.stderr.write(`${line}\n`);
  };
}

function formatHostUpgradeTargets(
  targets: Array<Record<string, any>> | undefined,
): string {
  return formatList(
    (targets ?? []).map((target) => {
      const artifact = `${target?.artifact ?? ""}`.trim();
      const channel = `${target?.channel ?? ""}`.trim();
      const version = `${target?.version ?? ""}`.trim();
      return `${artifact}${channel ? `@${channel}` : version ? `=${version}` : ""}`;
    }),
  );
}

function formatHostLroProgressDetail(progressSummary: Record<string, any>) {
  const parts: string[] = [];
  const phase = `${progressSummary.phase ?? ""}`.trim();
  if (phase) {
    parts.push(`phase=${phase}`);
  }
  if (Number.isFinite(progressSummary.progress)) {
    parts.push(`progress=${Math.round(Number(progressSummary.progress))}%`);
  }
  const targets = formatHostUpgradeTargets(progressSummary.targets);
  if (targets) {
    parts.push(`targets=${targets}`);
  }
  const components = formatList(progressSummary.components);
  if (components) {
    parts.push(`components=${components}`);
  }
  const reconciled = formatList(progressSummary.reconciled_components);
  if (reconciled) {
    parts.push(`reconciled=${reconciled}`);
  }
  const action = `${progressSummary.action ?? ""}`.trim();
  if (action) {
    parts.push(`action=${action}`);
  }
  const targetType = `${progressSummary.target_type ?? ""}`.trim();
  const target = `${progressSummary.target ?? ""}`.trim();
  if (targetType || target) {
    parts.push(`target=${`${targetType}:${target}`.replace(/^:/, "")}`);
  }
  const rollbackVersion = `${progressSummary.rollback_version ?? ""}`.trim();
  if (rollbackVersion) {
    parts.push(`rollback=${rollbackVersion}`);
  }
  const automaticRollbackVersion =
    `${progressSummary.automatic_rollback?.rollback_version ?? ""}`.trim();
  if (automaticRollbackVersion) {
    parts.push(`auto_rollback=${automaticRollbackVersion}`);
  }
  const message = `${progressSummary.message ?? ""}`.trim();
  if (message) {
    parts.push(`message=${JSON.stringify(message)}`);
  }
  return parts.join(" ");
}

function createHostLroProgressReporter(
  ctx: { globals: { json?: boolean; output?: string; quiet?: boolean } },
  entry: { host_id: string; name?: string | null; op_id: string },
) {
  if (ctx.globals.quiet) {
    return undefined;
  }
  let lastLine = "";
  return async (update: {
    status?: string;
    error?: string | null;
    progress_summary?: any;
  }) => {
    const prefix = entry.name?.trim() || entry.host_id;
    const parts = [
      `host ${prefix}`,
      `op=${entry.op_id}`,
      `status=${`${update.status ?? "unknown"}`.trim() || "unknown"}`,
    ];
    const progressSummary =
      update.progress_summary && typeof update.progress_summary === "object"
        ? update.progress_summary
        : undefined;
    if (progressSummary) {
      const detail = formatHostLroProgressDetail(progressSummary);
      if (detail) {
        parts.push(detail);
      }
    }
    const error = `${update.error ?? ""}`.trim();
    if (error) {
      parts.push(`error=${JSON.stringify(error)}`);
    }
    const line = parts.join(" ");
    if (line === lastLine) return;
    lastLine = line;
    process.stderr.write(`${line}\n`);
  };
}

const HOST_ONLINE_WINDOW_MS = 2 * 60 * 1000;

function isHostOnlineForUpgrade(host: {
  status?: string | null;
  last_seen?: string | null;
}): boolean {
  const status = `${host.status ?? ""}`.trim().toLowerCase();
  if (status !== "running" && status !== "active") {
    return false;
  }
  const lastSeen = `${host.last_seen ?? ""}`.trim();
  if (!lastSeen) return false;
  const ts = Date.parse(lastSeen);
  if (!Number.isFinite(ts)) return false;
  return Date.now() - ts <= HOST_ONLINE_WINDOW_MS;
}

function parseMetricsWindowMinutes(window?: string): number {
  const raw = `${window ?? "1h"}`.trim().toLowerCase();
  if (!raw) return 60;
  const match = /^([0-9]+)(m|h|d)?$/u.exec(raw);
  if (!match) {
    throw new Error("--window must look like 30m, 1h, or 7d");
  }
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error("--window must be positive");
  }
  const unit = match[2] ?? "m";
  if (unit === "m") return value;
  if (unit === "h") return value * 60;
  return value * 24 * 60;
}

function readSharedScratchDiskType(host: any): string {
  const explicit = `${host?.machine?.shared_disk_type ?? ""}`.trim();
  if (explicit) return explicit;
  const code = Number(host?.runtime?.metadata?.scratchDiskTypeCode);
  switch (code) {
    case 2:
      return "standard";
    case 3:
      return "balanced";
    case 4:
      return "ssd_io_m3";
    case 1:
      return "ssd";
    default:
      return "";
  }
}

function normalizeSharedScratchSizeForHost(host: any, sizeGb: number): number {
  if (`${host?.machine?.cloud ?? ""}`.trim().toLowerCase() !== "nebius") {
    return sizeGb;
  }
  return Math.max(
    NEBIUS_DISK_INCREMENT_GB,
    Math.ceil(sizeGb / NEBIUS_DISK_INCREMENT_GB) * NEBIUS_DISK_INCREMENT_GB,
  );
}

function sharedScratchSummary(host: any) {
  const sizeGb = Number(host?.machine?.shared_disk_gb ?? 0);
  const diskType = readSharedScratchDiskType(host);
  return {
    host_id: host.id,
    name: host.name ?? "",
    provider: host.machine?.cloud ?? "",
    status: host.status ?? "",
    shared_disk_gb:
      Number.isFinite(sizeGb) && sizeGb > 0 ? Math.floor(sizeGb) : null,
    shared_disk_type: diskType || null,
    mount: host.machine?.metadata?.shared_disk_mount ?? null,
    filesystem: host.machine?.metadata?.shared_disk_filesystem ?? null,
    provider_disk_id:
      host.runtime?.metadata?.diskIds?.scratch ??
      host.runtime?.metadata?.shared_disk_id ??
      host.machine?.metadata?.shared_disk_id ??
      null,
    provider_disk_name:
      host.runtime?.metadata?.shared_disk_name ??
      host.machine?.metadata?.shared_disk_name ??
      null,
  };
}

function parseHostProjectsStateFilter(opts: {
  state?: string;
  all?: boolean;
  status?: string;
}): (typeof HOST_PROJECT_STATE_FILTERS)[number] {
  const rawStatus = `${opts.status ?? ""}`.trim();
  const rawState = `${opts.state ?? ""}`.trim().toLowerCase();
  if (opts.all) {
    if (rawState && rawState !== "all") {
      throw new Error("cannot combine --all with --state other than 'all'");
    }
    return "all";
  }
  if (!rawState) return rawStatus ? "all" : "running";
  if (rawState === "deprovisioned") return "unprovisioned";
  if (
    HOST_PROJECT_STATE_FILTERS.includes(
      rawState as (typeof HOST_PROJECT_STATE_FILTERS)[number],
    )
  ) {
    return rawState as (typeof HOST_PROJECT_STATE_FILTERS)[number];
  }
  throw new Error(
    `invalid --state; expected one of ${HOST_PROJECT_STATE_FILTERS.join(", ")}${", or deprovisioned as an alias for unprovisioned"}`,
  );
}

function parseHostProjectsActionFilter(
  opts: {
    state?: string;
    status?: string;
  },
  action: "stop" | "restart",
): {
  state_filter: "running" | "all";
  project_state?: string;
} {
  const project_state = `${opts.status ?? ""}`.trim() || undefined;
  const rawState = `${opts.state ?? ""}`.trim().toLowerCase();

  if (project_state && rawState) {
    throw new Error("use either --state or --status, not both");
  }
  if (project_state) {
    return {
      state_filter: "all",
      project_state,
    };
  }
  if (!rawState) {
    return { state_filter: "running" };
  }
  if (rawState === "running" || rawState === "all") {
    return {
      state_filter: rawState,
    };
  }
  throw new Error(
    `invalid --state for host projects-${action}; expected running or all`,
  );
}

function parseFleetLatencyGateOption(value?: string): "enforce" | "advisory" {
  const mode = `${value ?? "enforce"}`.trim().toLowerCase();
  if (mode === "enforce" || mode === "advisory") return mode;
  throw new Error('--latency-gate must be "enforce" or "advisory"');
}

function parseManagedComponentKindsOption(values?: string[]) {
  const allowed = new Set(MANAGED_COMPONENT_KINDS);
  const normalized = (values ?? [])
    .flatMap((value) => `${value ?? ""}`.split(","))
    .map((value) => value.trim())
    .filter(Boolean);
  if (!normalized.length) {
    throw new Error(
      `specify at least one --component (${MANAGED_COMPONENT_KINDS.join(", ")})`,
    );
  }
  const invalid = normalized.filter(
    (value) => !allowed.has(value as (typeof MANAGED_COMPONENT_KINDS)[number]),
  );
  if (invalid.length) {
    throw new Error(
      `invalid component(s): ${invalid.join(", ")}; expected one of ${MANAGED_COMPONENT_KINDS.join(", ")}`,
    );
  }
  return [...new Set(normalized)] as (typeof MANAGED_COMPONENT_KINDS)[number][];
}

function parseRuntimeDeploymentPolicy(value?: string) {
  const policy = `${value ?? ""}`.trim();
  if (!policy) return undefined;
  if (policy === "restart_now" || policy === "drain_then_replace") {
    return policy;
  }
  throw new Error(
    "invalid --policy; expected restart_now or drain_then_replace",
  );
}

function parseRuntimeDeploymentTarget(opts: {
  component?: string;
  artifact?: string;
}) {
  const component = `${opts.component ?? ""}`.trim();
  const artifact = `${opts.artifact ?? ""}`.trim();
  if (!!component === !!artifact) {
    throw new Error("specify exactly one of --component or --artifact");
  }
  if (component) {
    const [parsed] = parseManagedComponentKindsOption([component]);
    return {
      target_type: "component" as const,
      target: parsed,
    };
  }
  const allowed = new Set([
    "project-host",
    "container-runtime",
    "project-bundle",
    "tools",
    "bootstrap-environment",
  ]);
  if (!allowed.has(artifact)) {
    throw new Error(
      "invalid --artifact; expected project-host, container-runtime, project-bundle, tools, or bootstrap-environment",
    );
  }
  return {
    target_type: "artifact" as const,
    target: artifact,
  };
}

async function dryRunHostRuntimeDeploymentRollback({
  ctx,
  host,
  target_type,
  target,
  version,
  last_known_good,
}: {
  ctx: any;
  host: { id: string; name?: string | null };
  target_type: "artifact" | "component";
  target: string;
  version?: string;
  last_known_good?: boolean;
}) {
  const status = await ctx.hub.hosts.getHostRuntimeDeploymentStatus({
    id: host.id,
  });
  const key = `${target_type}:${target}`;
  const rollbackTarget = (status.rollback_targets ?? []).find(
    (candidate: any) =>
      `${candidate?.target_type ?? ""}:${candidate?.target ?? ""}` === key,
  ) as any;
  const explicitVersion = `${version ?? ""}`.trim();
  if (explicitVersion) {
    return {
      host_id: host.id,
      name: host.name ?? undefined,
      dry_run: true,
      target_type,
      target,
      rollback_version: explicitVersion,
      rollback_source: "explicit",
      desired_version: rollbackTarget?.desired_version ?? "",
      current_version: rollbackTarget?.current_version ?? "",
      previous_version: rollbackTarget?.previous_version ?? "",
      last_known_good_version: rollbackTarget?.last_known_good_version ?? "",
    };
  }
  if (!rollbackTarget) {
    throw new Error(`no rollback target found for ${key}`);
  }
  const rollbackVersion =
    `${last_known_good ? rollbackTarget.last_known_good_version : (rollbackTarget.previous_version ?? "")}`.trim();
  if (!rollbackVersion) {
    throw new Error(
      last_known_good
        ? `no last-known-good rollback version found for ${key}`
        : `no previous rollback version found for ${key}`,
    );
  }
  return {
    host_id: host.id,
    name: host.name ?? undefined,
    dry_run: true,
    target_type,
    target,
    rollback_version: rollbackVersion,
    rollback_source: last_known_good ? "last_known_good" : "previous_version",
    desired_version: rollbackTarget.desired_version ?? "",
    current_version: rollbackTarget.current_version ?? "",
    previous_version: rollbackTarget.previous_version ?? "",
    last_known_good_version: rollbackTarget.last_known_good_version ?? "",
  };
}

function projectHostRuntimeStackTargets(version: string) {
  return [
    {
      target_type: "artifact",
      target: "project-host",
      desired_version: version,
    },
    ...MANAGED_COMPONENT_KINDS.map((component) => ({
      target_type: "component",
      target: component,
      desired_version: version,
    })),
  ];
}

function deploymentUpsertFromRecord(record: any) {
  return {
    target_type: record.target_type,
    target: record.target,
    desired_version: record.desired_version,
    rollout_policy: record.rollout_policy,
    drain_deadline_seconds: record.drain_deadline_seconds,
    rollout_reason: record.rollout_reason,
    metadata: record.metadata,
  };
}

async function resumeHostRuntimeDeploymentDefault({
  ctx,
  host,
  parsedTarget,
  runtimeStack = false,
}: {
  ctx: any;
  host: { id: string; name?: string | null };
  parsedTarget: { target_type: "artifact" | "component"; target: string };
  runtimeStack?: boolean;
}) {
  const current = await ctx.hub.hosts.listHostRuntimeDeployments({
    scope_type: "host",
    id: host.id,
  });
  const remaining = current
    .filter(
      (deployment: any) =>
        !(
          (deployment.target_type === parsedTarget.target_type &&
            deployment.target === parsedTarget.target) ||
          (runtimeStack &&
            parsedTarget.target_type === "artifact" &&
            parsedTarget.target === "project-host" &&
            deployment.target_type === "component" &&
            PROJECT_HOST_RUNTIME_STACK_COMPONENTS.has(`${deployment.target}`))
        ),
    )
    .map(deploymentUpsertFromRecord);
  const removed = current.length !== remaining.length;
  const deployments = removed
    ? await ctx.hub.hosts.setHostRuntimeDeployments({
        scope_type: "host",
        id: host.id,
        deployments: remaining,
        replace: true,
      })
    : current;
  return {
    host_id: host.id,
    host_name: host.name,
    target_type: parsedTarget.target_type,
    target: parsedTarget.target,
    removed,
    deployments,
  };
}

function formatList(values: unknown): string {
  if (!Array.isArray(values) || values.length === 0) return "";
  return values.map((value) => `${value ?? ""}`.trim()).join(", ");
}

function runtimeArtifactTargetForUpgradeArtifact(artifact: string): string {
  return artifact === "project" ? "project-bundle" : artifact;
}

function hostOverridesUpgradeArtifact({
  host,
  artifacts,
}: {
  host: HostRow;
  artifacts: string[];
}): boolean {
  const summary = host.runtime_exception_summary;
  const overrideTargets = new Set<string>(
    summary?.host_overrides != null
      ? summary.host_overrides
          .filter(({ target_type }) => target_type === "artifact")
          .map(({ target }) => target)
      : (summary?.host_override_targets ?? []),
  );
  return artifacts.some((artifact) =>
    overrideTargets.has(runtimeArtifactTargetForUpgradeArtifact(artifact)),
  );
}

function formatBytesValue(value: unknown): string {
  const bytes = Number(value ?? 0);
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  return humanSize(bytes, { binary: true });
}

function formatEpochMilliseconds(value: unknown): string {
  const milliseconds = Number(value);
  if (!Number.isFinite(milliseconds) || milliseconds <= 0) return "";
  return new Date(milliseconds).toISOString();
}

function hostConatPersistRow(host: any): Record<string, unknown> {
  const current = host.metrics?.current;
  const latestHistory = host.metrics?.history?.points?.at(-1);
  const persist =
    current?.conat_persist ??
    latestHistory?.conat_persist ??
    host.metrics?.history?.latest?.conat_persist;
  return {
    host_id: host.id,
    name: host.name ?? "",
    status: host.status ?? "",
    collected_at:
      persist?.collected_at ??
      latestHistory?.collected_at ??
      current?.collected_at ??
      null,
    available: persist?.available === true,
    ready: persist?.ready === true,
    pid: persist?.pid ?? null,
    uptime_seconds: persist?.uptime_seconds ?? null,
    rss_bytes: persist?.rss_bytes ?? null,
    heap_used_bytes: persist?.heap_used_bytes ?? null,
    heap_total_bytes: persist?.heap_total_bytes ?? null,
    external_bytes: persist?.external_bytes ?? null,
    array_buffers_bytes: persist?.array_buffers_bytes ?? null,
    v8_large_object_space_used_bytes:
      persist?.v8_large_object_space_used_bytes ?? null,
    event_loop_utilization: persist?.event_loop_utilization ?? null,
    subscriptions: persist?.local_client_subscriptions ?? null,
    open_streams: persist?.open_streams ?? null,
    open_disk_streams: persist?.open_disk_streams ?? null,
    open_ephemeral_streams: persist?.open_ephemeral_streams ?? null,
    cached_streams: persist?.cached_streams ?? null,
    cached_references: persist?.cached_references ?? null,
    opened_streams_total: persist?.opened_streams_total ?? null,
    closed_streams_total: persist?.closed_streams_total ?? null,
    maintenance_enabled: persist?.maintenance_enabled ?? null,
    maintenance_catalog_healthy: persist?.maintenance_catalog_healthy ?? null,
    maintenance_tracking_coverage:
      persist?.maintenance_tracking_coverage ?? null,
    maintenance_open_paths: persist?.maintenance_open_paths ?? null,
    maintenance_present_databases:
      persist?.maintenance_present_databases ?? null,
    maintenance_present_file_bytes:
      persist?.maintenance_present_file_bytes ?? null,
    maintenance_present_wal_bytes:
      persist?.maintenance_present_wal_bytes ?? null,
    maintenance_last_scan_completed_at_ms:
      persist?.maintenance_last_scan_completed_at_ms ?? null,
    diagnostics_duration_ms: persist?.diagnostics_duration_ms ?? null,
    error: persist?.error ?? null,
  };
}

function formatHostConatPersistRows(
  rows: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  return rows.map((row) => ({
    name: row.name || row.host_id,
    state: !row.available ? "unavailable" : row.ready ? "ready" : "starting",
    rss: formatBytesValue(row.rss_bytes),
    heap_used: formatBytesValue(row.heap_used_bytes),
    streams: row.open_streams ?? "",
    disk: row.open_disk_streams ?? "",
    ephemeral: row.open_ephemeral_streams ?? "",
    databases: row.maintenance_present_databases ?? "",
    sqlite: formatBytesValue(row.maintenance_present_file_bytes),
    wal: formatBytesValue(row.maintenance_present_wal_bytes),
    scan_at: formatEpochMilliseconds(row.maintenance_last_scan_completed_at_ms),
    sampled_at: row.collected_at ?? "",
    error: row.error ?? "",
  }));
}

function formatArtifactReferences(value: unknown): string {
  if (!Array.isArray(value) || value.length === 0) return "";
  return value
    .map((entry) => {
      const version = `${(entry as any)?.version ?? ""}`.trim();
      const projectCount = Number((entry as any)?.project_count ?? 0) || 0;
      if (!version || projectCount <= 0) return "";
      return `${version} x${projectCount}`;
    })
    .filter(Boolean)
    .join(", ");
}

function formatRetentionKeepCount(value: unknown): string {
  const count = Number(value ?? 0);
  if (!Number.isFinite(count) || count < 0) return "";
  return `${Math.floor(count)}`;
}

function formatRuntimeDeploymentRows(
  deployments: Array<Record<string, unknown>> | undefined,
): Record<string, unknown>[] {
  return (deployments ?? []).map((deployment) => ({
    scope: deployment.scope_type ?? "",
    target_type: deployment.target_type ?? "",
    target: deployment.target ?? "",
    desired_version: deployment.desired_version ?? "",
    policy: deployment.rollout_policy ?? "",
    reason: deployment.rollout_reason ?? "",
    drain_deadline_seconds: deployment.drain_deadline_seconds ?? "",
    updated_at: deployment.updated_at ?? "",
  }));
}

function formatFieldValueRows(
  values: Record<string, unknown>,
): Record<string, unknown>[] {
  return Object.entries(values).map(([field, value]) => ({
    field,
    value: Array.isArray(value) ? formatList(value) : (value ?? ""),
  }));
}

function formatObservedTargetRows(
  targets: Array<Record<string, unknown>> | undefined,
): Record<string, unknown>[] {
  return (targets ?? []).map((target) => ({
    target_type: target.target_type ?? "",
    target: target.target ?? "",
    desired_version: target.desired_version ?? "",
    policy: target.rollout_policy ?? "",
    runtime_state: target.observed_runtime_state ?? "",
    version_state: target.observed_version_state ?? "",
    current_version: target.current_version ?? "",
    current_build_id: target.current_build_id ?? "",
    installed_versions: formatList(target.installed_versions),
    running_versions: formatList(target.running_versions),
    running_pids: formatList(target.running_pids),
    enabled: target.enabled ?? "",
    managed: target.managed ?? "",
  }));
}

function formatObservedArtifactRows(
  artifacts: Array<Record<string, unknown>> | undefined,
): Record<string, unknown>[] {
  return (artifacts ?? []).map((artifact) => ({
    artifact: artifact.artifact ?? "",
    current_version: artifact.current_version ?? "",
    current_build_id: artifact.current_build_id ?? "",
    installed_versions: formatList(artifact.installed_versions),
    installed_bytes_total: formatBytesValue(artifact.installed_bytes_total),
    referenced_versions: formatArtifactReferences(artifact.referenced_versions),
    retention_keep_count: formatRetentionKeepCount(
      (artifact.retention_policy as any)?.keep_count,
    ),
    retention_max_bytes: formatBytesValue(
      (artifact.retention_policy as any)?.max_bytes,
    ),
  }));
}

function formatRollbackTargetRows(
  targets: Array<Record<string, unknown>> | undefined,
): Record<string, unknown>[] {
  return (targets ?? []).map((target) => ({
    target_type: target.target_type ?? "",
    target: target.target ?? "",
    artifact: target.artifact ?? "",
    desired_version: target.desired_version ?? "",
    current_version: target.current_version ?? "",
    previous_version: target.previous_version ?? "",
    last_known_good_version: target.last_known_good_version ?? "",
    retained_versions: formatList(target.retained_versions),
    referenced_versions: formatArtifactReferences(target.referenced_versions),
    protected_versions: formatList(target.protected_versions),
    prune_candidate_versions: formatList(target.prune_candidate_versions),
    retained_bytes_total: formatBytesValue(target.retained_bytes_total),
    protected_bytes_total: formatBytesValue(target.protected_bytes_total),
    prune_candidate_bytes_total: formatBytesValue(
      target.prune_candidate_bytes_total,
    ),
    retention_keep_count: formatRetentionKeepCount(
      (target.retention_policy as any)?.keep_count,
    ),
    retention_max_bytes: formatBytesValue(
      (target.retention_policy as any)?.max_bytes,
    ),
  }));
}

function formatHostDeployHistoryRequested(
  summary: Record<string, any>,
): string {
  const input = summary.input ?? {};
  switch (`${summary.kind ?? ""}`) {
    case "host-upgrade-software":
      return formatHostUpgradeTargets(input.targets ?? []);
    case "host-rollout-managed-components":
    case "host-reconcile-runtime-deployments":
      return formatList(input.components);
    case "host-rollback-runtime-deployments":
      return `${input.target_type ?? ""}:${input.target ?? ""}`.replace(
        /^:/,
        "",
      );
    default:
      return "";
  }
}

function formatHostDeployHistoryVersion(summary: Record<string, any>): string {
  const input = summary.input ?? {};
  if (`${summary.kind ?? ""}` === "host-rollback-runtime-deployments") {
    return `${input.version ?? ""}`.trim() || "";
  }
  return "";
}

function formatHostDeployHistoryReason(summary: Record<string, any>): string {
  const input = summary.input ?? {};
  const reason = `${input.reason ?? ""}`.trim();
  if (reason) return reason;
  if (`${summary.kind ?? ""}` === "host-upgrade-software") {
    return input.align_runtime_stack ? "align_runtime_stack" : "";
  }
  return "";
}

function formatHostDeployHistoryKind(kind: string): string {
  switch (kind) {
    case "host-upgrade-software":
      return "upgrade";
    case "host-reconcile-software":
      return "reconcile-software";
    case "host-reconcile-runtime-deployments":
      return "reconcile-runtime";
    case "host-rollback-runtime-deployments":
      return "rollback";
    case "host-rollout-managed-components":
      return "rollout";
    default:
      return kind;
  }
}

function formatHostRootfsRows(
  rows: Array<Record<string, any>> | undefined,
): Record<string, unknown>[] {
  return (rows ?? []).map((row) => ({
    image: row.image ?? "",
    size: formatBytesValue(row.size_bytes),
    projects: row.project_count ?? 0,
    running: row.running_project_count ?? 0,
    managed: row.managed ? "yes" : "",
    release_state: row.release_gc_status ?? "",
    gc_eligible: row.host_gc_eligible ? "yes" : "",
    cached_at: row.cached_at ?? "",
  }));
}

function summarizeHostDeployHistory(
  rows: Array<Record<string, any>>,
): Array<Record<string, unknown>> {
  return rows
    .filter((row) => HOST_DEPLOY_HISTORY_KINDS.has(`${row.kind ?? ""}`))
    .map((row) => ({
      op_id: row.op_id ?? "",
      kind: formatHostDeployHistoryKind(`${row.kind ?? ""}`),
      status: row.status ?? "",
      requested: formatHostDeployHistoryRequested(row),
      version: formatHostDeployHistoryVersion(row),
      reason: formatHostDeployHistoryReason(row),
      created_at: row.created_at ?? "",
      started_at: row.started_at ?? "",
      finished_at: row.finished_at ?? "",
      error: row.error ?? "",
    }));
}

function printNamedSection(
  title: string,
  rows: Record<string, unknown>[],
): void {
  console.log(title);
  printArrayTable(rows);
  console.log("");
}

function printHostRuntimeLogsHuman(
  emitProjectFileCatHumanContent: (content: string) => void,
  logs: HostRuntimeLogRow[],
): void {
  logs.forEach((log, index) => {
    const requestedSource = `${log.requested_source ?? log.source ?? "project-host"}`;
    const resolvedSource = `${log.source ?? ""}`.trim();
    const title =
      resolvedSource && resolvedSource !== requestedSource
        ? `${requestedSource} (${resolvedSource})`
        : requestedSource;
    console.log(title);
    if (log.error) {
      console.log(`ERROR: ${log.error}`);
    } else if (`${log.text ?? ""}`.trim()) {
      emitProjectFileCatHumanContent(log.text ?? "");
    } else {
      console.log("(no output)");
    }
    if (index < logs.length - 1) {
      console.log("");
    }
  });
}

type HostDeployStatusData = {
  host_id: string;
  name?: string | null;
  configured?: Array<Record<string, unknown>>;
  effective?: Array<Record<string, unknown>>;
  observed_artifacts?: Array<Record<string, unknown>>;
  observed_components?: Array<Record<string, unknown>>;
  observed_host_agent?: Record<string, unknown>;
  observed_targets?: Array<Record<string, unknown>>;
  rollback_targets?: Array<Record<string, unknown>>;
  observation_error?: unknown;
  // Present when acp-worker data is available. `done` is true once the
  // desired worker is running; older draining workers do not affect it.
  acp_worker?: AcpWorkerVersionClassification & { summary: string };
};

// Classify the acp-worker versions in a deploy status. Older workers that are
// still draining after an upgrade are the normal state (drain_then_replace)
// and never make the rollout count as unfinished.
export function acpWorkerVersionsFromDeployStatus(
  data: Pick<HostDeployStatusData, "observed_components" | "observed_targets">,
): (AcpWorkerVersionClassification & { summary: string }) | undefined {
  const target = (data.observed_targets ?? []).find(
    (row) =>
      `${row.target_type ?? ""}`.trim() === "component" &&
      `${row.target ?? ""}`.trim() === "acp-worker",
  );
  const component = (data.observed_components ?? []).find(
    (row) => `${row.component ?? ""}`.trim() === "acp-worker",
  );
  const source = target ?? component;
  if (!source) return undefined;
  const classification = classifyAcpWorkerVersions({
    desired_version: source.desired_version as string | undefined,
    running_versions: Array.isArray(source.running_versions)
      ? (source.running_versions as string[])
      : [],
    // Host-reported policy first, as the server checks do.
    rollout_policy: (component?.upgrade_policy ?? target?.rollout_policy) as
      | string
      | undefined,
  });
  return {
    ...classification,
    summary: describeAcpWorkerVersions(classification),
  };
}

type HostGetRuntimeSummary = {
  targets: Array<{
    target: string;
    artifact?: string;
    desired_version: string;
    installed_version?: string;
    running_versions?: string[];
    runtime_state?: string;
    version_state?: string;
    policy?: string;
    executor: string;
    repair_path: string;
    rollback_hint?: string;
    note?: string;
  }>;
  repair_state: {
    bootstrap_summary_status?: string;
    bootstrap_summary_message?: string;
    bootstrap_last_reconcile_result?: string;
    bootstrap_last_reconcile_finished_at?: string;
    bootstrap_last_error?: string;
    project_host_last_known_good_version?: string;
    project_host_pending_rollout?: string;
    project_host_last_automatic_rollback?: string;
  };
  observation_error?: string;
  fetch_error?: string;
};

function artifactLabelForTarget(target?: string): string | undefined {
  const normalized = `${target ?? ""}`.trim();
  return normalized || undefined;
}

function formatRollbackHint({
  previous_version,
  last_known_good_version,
}: {
  previous_version?: unknown;
  last_known_good_version?: unknown;
}): string | undefined {
  const previous = `${previous_version ?? ""}`.trim();
  const lastKnownGood = `${last_known_good_version ?? ""}`.trim();
  const parts: string[] = [];
  if (previous) {
    parts.push(`prev=${previous}`);
  }
  if (lastKnownGood) {
    parts.push(`lkg=${lastKnownGood}`);
  }
  return parts.length ? parts.join(", ") : undefined;
}

function runtimeExecutorForTarget({
  target_type,
  target,
}: {
  target_type?: string;
  target?: string;
}): string {
  const targetType = `${target_type ?? ""}`.trim();
  const targetName = `${target ?? ""}`.trim();
  if (targetType === "artifact") {
    if (targetName === "bootstrap-environment") {
      return "bootstrap-reconcile";
    }
    return "host-upgrade";
  }
  return "runtime-reconcile";
}

function runtimeRepairPathForTarget({
  target_type,
  target,
  policy,
}: {
  target_type?: string;
  target?: string;
  policy?: string;
}): string {
  const targetType = `${target_type ?? ""}`.trim();
  const targetName = `${target ?? ""}`.trim();
  const rolloutPolicy = `${policy ?? ""}`.trim();
  if (targetType === "artifact") {
    if (targetName === "project-host") {
      return "ssh-reconcile fallback";
    }
    if (targetName === "bootstrap-environment") {
      return "ssh bootstrap repair";
    }
    return "reinstall artifact";
  }
  if (targetName === "project-host") {
    return "host-agent rollback, ssh fallback";
  }
  if (rolloutPolicy === "drain_then_replace") {
    return "drain then replace";
  }
  return "restart managed component";
}

function buildHostGetRuntimeSummary({
  host,
  status,
}: {
  host: any;
  status: HostRuntimeDeploymentStatus;
}): HostGetRuntimeSummary {
  const observedArtifactByName = new Map(
    (status.observed_artifacts ?? []).map((artifact) => [
      artifact.artifact,
      artifact,
    ]),
  );
  const observedTargetByKey = new Map(
    (status.observed_targets ?? []).map((target) => [
      `${target.target_type}:${target.target}`,
      target,
    ]),
  );
  const rollbackTargetByKey = new Map(
    (status.rollback_targets ?? []).map((target) => [
      `${target.target_type}:${target.target}`,
      target,
    ]),
  );
  const targets = (status.effective ?? []).map((deployment) => {
    const key = `${deployment.target_type}:${deployment.target}`;
    const observedTarget = observedTargetByKey.get(key);
    const rollbackTarget = rollbackTargetByKey.get(key);
    const artifact = artifactLabelForTarget(
      deployment.target_type === "artifact"
        ? `${deployment.target ?? ""}`
        : `${rollbackTarget?.artifact ?? "project-host"}`,
    );
    const observedArtifact = artifact
      ? observedArtifactByName.get(artifact as any)
      : undefined;
    return {
      target: key,
      artifact,
      desired_version: `${deployment.desired_version ?? ""}`.trim(),
      installed_version:
        `${observedTarget?.current_version ?? observedArtifact?.current_version ?? rollbackTarget?.current_version ?? ""}`.trim() ||
        undefined,
      running_versions:
        Array.isArray(observedTarget?.running_versions) &&
        observedTarget.running_versions.length
          ? observedTarget.running_versions
          : undefined,
      runtime_state:
        `${observedTarget?.observed_runtime_state ?? ""}`.trim() || undefined,
      version_state:
        `${observedTarget?.observed_version_state ?? ""}`.trim() || undefined,
      policy:
        `${deployment.rollout_policy ?? observedTarget?.rollout_policy ?? ""}`.trim() ||
        undefined,
      executor: runtimeExecutorForTarget(deployment),
      repair_path: runtimeRepairPathForTarget({
        ...deployment,
        policy: deployment.rollout_policy ?? observedTarget?.rollout_policy,
      }),
      rollback_hint: formatRollbackHint({
        previous_version: rollbackTarget?.previous_version,
        last_known_good_version: rollbackTarget?.last_known_good_version,
      }),
      note:
        key === "component:acp-worker"
          ? acpWorkerDrainingNote(
              classifyAcpWorkerVersions({
                desired_version:
                  observedTarget?.desired_version ?? deployment.desired_version,
                running_versions: observedTarget?.running_versions,
                rollout_policy:
                  deployment.rollout_policy ?? observedTarget?.rollout_policy,
              }),
            )
          : undefined,
    };
  });
  const projectHostAgent = status.observed_host_agent?.project_host;
  const pendingRollout = projectHostAgent?.pending_rollout
    ? `${projectHostAgent.pending_rollout.target_version} <= ${projectHostAgent.pending_rollout.previous_version}${projectHostAgent.pending_rollout.started_at ? ` @ ${projectHostAgent.pending_rollout.started_at}` : ""}`
    : undefined;
  const automaticRollback = projectHostAgent?.last_automatic_rollback
    ? `${projectHostAgent.last_automatic_rollback.target_version} -> ${projectHostAgent.last_automatic_rollback.rollback_version}${projectHostAgent.last_automatic_rollback.finished_at ? ` @ ${projectHostAgent.last_automatic_rollback.finished_at}` : ""}${projectHostAgent.last_automatic_rollback.reason ? ` (${projectHostAgent.last_automatic_rollback.reason})` : ""}`
    : undefined;
  return {
    targets,
    repair_state: {
      bootstrap_summary_status:
        `${host?.bootstrap_lifecycle?.summary_status ?? ""}`.trim() ||
        undefined,
      bootstrap_summary_message:
        `${host?.bootstrap_lifecycle?.summary_message ?? ""}`.trim() ||
        undefined,
      bootstrap_last_reconcile_result:
        `${host?.bootstrap_lifecycle?.last_reconcile_result ?? ""}`.trim() ||
        undefined,
      bootstrap_last_reconcile_finished_at:
        `${host?.bootstrap_lifecycle?.last_reconcile_finished_at ?? ""}`.trim() ||
        undefined,
      bootstrap_last_error:
        `${host?.bootstrap_lifecycle?.last_error ?? ""}`.trim() || undefined,
      project_host_last_known_good_version:
        `${projectHostAgent?.last_known_good_version ?? ""}`.trim() ||
        undefined,
      project_host_pending_rollout: pendingRollout,
      project_host_last_automatic_rollback: automaticRollback,
    },
    observation_error: `${status.observation_error ?? ""}`.trim() || undefined,
  };
}

function formatHostGetRuntimeTargetRows(
  targets: HostGetRuntimeSummary["targets"] | undefined,
): Record<string, unknown>[] {
  return (targets ?? []).map((target) => ({
    target: target.target,
    artifact: target.artifact ?? "",
    desired: target.desired_version ?? "",
    installed: target.installed_version ?? "",
    running: formatList(target.running_versions),
    runtime: target.runtime_state ?? "",
    version: target.version_state ?? "",
    policy: target.policy ?? "",
    executor: target.executor,
    repair: target.repair_path,
    rollback: target.rollback_hint ?? "",
    note: target.note ?? "",
  }));
}

function isAuthorizationErrorMessage(message: string | undefined): boolean {
  const normalized = `${message ?? ""}`.trim().toLowerCase();
  return (
    normalized.includes("not authorized") ||
    normalized.includes("unauthorized") ||
    normalized.includes("permission denied")
  );
}

function emitHostGetHuman({
  host,
  runtime_status,
}: {
  host: Record<string, any>;
  runtime_status?: HostGetRuntimeSummary | null;
}): void {
  console.log(`Host ID: ${host.host_id}`);
  if (`${host.name ?? ""}`.trim()) {
    console.log(`Name: ${host.name}`);
  }
  console.log("");
  printNamedSection(
    "Host",
    formatFieldValueRows({
      status: host.status ?? "",
      bay_id: host.bay_id ?? "",
      region: host.region ?? "",
      pricing_model: host.pricing_model ?? "",
      desired_pricing_model: host.desired_pricing_model ?? "",
      effective_pricing_model: host.effective_pricing_model ?? "",
      funding_mode: host.funding_mode ?? "",
      recovery_phase: host.recovery_phase ?? "",
      interruption_restore_policy: host.interruption_restore_policy ?? "",
      size: host.size ?? "",
      gpu: host.gpu ? "yes" : "",
      scope: host.scope ?? "",
      last_seen: host.last_seen ?? "",
      version: host.version ?? "",
      project_bundle_version: host.project_bundle_version ?? "",
      tools_version: host.tools_version ?? "",
    }),
  );
  printNamedSection(
    "Endpoints",
    formatFieldValueRows({
      public_ip: host.public_ip ?? "",
      private_ip: host.private_ip ?? "",
      network_observed_at: host.network_observed_at ?? "",
      public_url: host.public_url ?? "",
      internal_url: host.internal_url ?? "",
      ssh_server: host.ssh_server ?? "",
      provider_instance_id: host.provider_instance_id ?? "",
    }),
  );
  const machine = host.machine ?? {};
  printNamedSection(
    "Machine",
    formatFieldValueRows({
      cloud: machine.cloud ?? "",
      zone: machine.zone ?? "",
      machine_type: machine.machine_type ?? "",
      disk_gb: machine.disk_gb ?? "",
      disk_type: machine.disk_type ?? "",
      storage_mode: machine.storage_mode ?? "",
    }),
  );
  if (runtime_status?.targets?.length) {
    printNamedSection(
      "Runtime Targets",
      formatHostGetRuntimeTargetRows(runtime_status.targets),
    );
  }
  if (runtime_status) {
    printNamedSection(
      "Repair State",
      formatFieldValueRows(runtime_status.repair_state),
    );
    if (`${runtime_status.observation_error ?? ""}`.trim()) {
      console.log(`Observation Error: ${runtime_status.observation_error}`);
      console.log("");
    }
    if (`${runtime_status.fetch_error ?? ""}`.trim()) {
      if (isAuthorizationErrorMessage(runtime_status.fetch_error)) {
        console.log("Runtime details: unavailable for this account.");
      } else {
        console.log(`Runtime Status Error: ${runtime_status.fetch_error}`);
      }
      console.log("");
    }
  }
}

function shouldLoadRuntimeStatusForHostGet(host: {
  status?: string | null;
}): boolean {
  const status = `${host?.status ?? ""}`.trim().toLowerCase();
  return status !== "deprovisioned" && status !== "deleted";
}

function componentArtifact(
  component: (typeof MANAGED_COMPONENT_KINDS)[number],
  data: HostDeployStatusData,
): string {
  const observed = (data.observed_components ?? []).find(
    (row) => row.component === component,
  );
  const artifact = `${observed?.artifact ?? ""}`.trim();
  return artifact || DEFAULT_COMPONENT_ARTIFACT;
}

function filterDeploymentsForComponent(
  deployments: Array<Record<string, unknown>> | undefined,
  component: (typeof MANAGED_COMPONENT_KINDS)[number],
  data: HostDeployStatusData,
): Array<Record<string, unknown>> {
  const artifact = componentArtifact(component, data);
  return (deployments ?? []).filter((deployment) => {
    const targetType = `${deployment.target_type ?? ""}`.trim();
    const target = `${deployment.target ?? ""}`.trim();
    if (targetType === "component") return target === component;
    if (targetType === "artifact") return target === artifact;
    return false;
  });
}

function filterObservedTargetsForComponent(
  targets: Array<Record<string, unknown>> | undefined,
  component: (typeof MANAGED_COMPONENT_KINDS)[number],
  data: HostDeployStatusData,
): Array<Record<string, unknown>> {
  const artifact = componentArtifact(component, data);
  return (targets ?? []).filter((target) => {
    const targetType = `${target.target_type ?? ""}`.trim();
    const targetName = `${target.target ?? ""}`.trim();
    if (targetType === "component") return targetName === component;
    if (targetType === "artifact") return targetName === artifact;
    return false;
  });
}

function filterRollbackTargetsForComponent(
  targets: Array<Record<string, unknown>> | undefined,
  component: (typeof MANAGED_COMPONENT_KINDS)[number],
  data: HostDeployStatusData,
): Array<Record<string, unknown>> {
  const artifact = componentArtifact(component, data);
  return (targets ?? []).filter((target) => {
    const targetType = `${target.target_type ?? ""}`.trim();
    const targetName = `${target.target ?? ""}`.trim();
    if (targetType === "component") return targetName === component;
    if (targetType === "artifact") return targetName === artifact;
    return false;
  });
}

function filterHostDeployStatusData(
  data: HostDeployStatusData,
  components?: (typeof MANAGED_COMPONENT_KINDS)[number][],
): HostDeployStatusData {
  if (!components?.length) return data;
  const selected = new Set(components);
  const relevantArtifacts = new Set(
    components.map((component) => componentArtifact(component, data)),
  );
  const keepTarget = (row: Record<string, unknown>) => {
    const targetType = `${row.target_type ?? ""}`.trim();
    const target = `${row.target ?? ""}`.trim();
    if (targetType === "component") return selected.has(target as any);
    if (targetType === "artifact") return relevantArtifacts.has(target);
    return false;
  };
  return {
    ...data,
    configured: (data.configured ?? []).filter(keepTarget),
    effective: (data.effective ?? []).filter(keepTarget),
    observed_artifacts: (data.observed_artifacts ?? []).filter((artifact) =>
      relevantArtifacts.has(`${artifact.artifact ?? ""}`.trim()),
    ),
    observed_components: (data.observed_components ?? []).filter((component) =>
      selected.has(`${component.component ?? ""}`.trim() as any),
    ),
    observed_host_agent: selected.has("project-host")
      ? data.observed_host_agent
      : undefined,
    observed_targets: (data.observed_targets ?? []).filter(keepTarget),
    rollback_targets: (data.rollback_targets ?? []).filter(keepTarget),
  };
}

function resolveHumanStatusComponents(
  data: HostDeployStatusData,
  selected?: (typeof MANAGED_COMPONENT_KINDS)[number][],
): (typeof MANAGED_COMPONENT_KINDS)[number][] {
  if (selected?.length) return selected;
  const seen = new Set<string>();
  for (const row of data.observed_components ?? []) {
    const component = `${row.component ?? ""}`.trim();
    if (component) seen.add(component);
  }
  for (const row of data.configured ?? []) {
    if (`${row.target_type ?? ""}`.trim() !== "component") continue;
    const component = `${row.target ?? ""}`.trim();
    if (component) seen.add(component);
  }
  for (const row of data.effective ?? []) {
    if (`${row.target_type ?? ""}`.trim() !== "component") continue;
    const component = `${row.target ?? ""}`.trim();
    if (component) seen.add(component);
  }
  return MANAGED_COMPONENT_KINDS.filter((component) => seen.has(component));
}

function emitHostDeployStatusHuman(
  data: HostDeployStatusData,
  selectedComponents?: (typeof MANAGED_COMPONENT_KINDS)[number][],
): void {
  console.log(`Host ID: ${data.host_id}`);
  if (`${data.name ?? ""}`.trim()) {
    console.log(`Name: ${data.name}`);
  }
  console.log("");
  const artifactRows = formatObservedArtifactRows(data.observed_artifacts);
  if (artifactRows.length) {
    printNamedSection("Observed Artifacts", artifactRows);
  }
  const components = resolveHumanStatusComponents(data, selectedComponents);
  if (!components.length && !artifactRows.length) {
    console.log("No matching components or artifacts.");
    console.log("");
  }
  for (const component of components) {
    const observed = (data.observed_components ?? []).find(
      (row) => row.component === component,
    );
    const observedTarget = (data.observed_targets ?? []).find(
      (row) =>
        row.target_type === "component" &&
        `${row.target ?? ""}`.trim() === component,
    );
    const hostAgentProjectHost =
      component === "project-host"
        ? (data.observed_host_agent?.project_host as
            | Record<string, unknown>
            | undefined)
        : undefined;
    const artifact = componentArtifact(component, data);
    const observedArtifact = (data.observed_artifacts ?? []).find(
      (row) => `${row.artifact ?? ""}`.trim() === artifact,
    );
    console.log(`Component: ${component}`);
    printArrayTable(
      formatFieldValueRows({
        artifact,
        artifact_current_version: observedArtifact?.current_version ?? "",
        artifact_current_build_id: observedArtifact?.current_build_id ?? "",
        artifact_installed_versions: observedArtifact?.installed_versions ?? [],
        enabled: observedTarget?.enabled ?? observed?.enabled ?? "",
        managed: observedTarget?.managed ?? observed?.managed ?? "",
        runtime_state:
          observedTarget?.observed_runtime_state ??
          observed?.runtime_state ??
          "",
        version_state:
          observedTarget?.observed_version_state ??
          observed?.version_state ??
          "",
        desired_version:
          observedTarget?.desired_version ?? observed?.desired_version ?? "",
        running_versions:
          observedTarget?.running_versions ?? observed?.running_versions ?? [],
        running_pids:
          observedTarget?.running_pids ?? observed?.running_pids ?? [],
        ...(component === "acp-worker" && data.acp_worker
          ? { acp_worker_rollout: data.acp_worker.summary }
          : {}),
        host_agent_last_known_good_version:
          hostAgentProjectHost?.last_known_good_version ?? "",
        host_agent_pending_target_version:
          (hostAgentProjectHost?.pending_rollout as any)?.target_version ?? "",
        host_agent_pending_previous_version:
          (hostAgentProjectHost?.pending_rollout as any)?.previous_version ??
          "",
        host_agent_pending_started_at:
          (hostAgentProjectHost?.pending_rollout as any)?.started_at ?? "",
        host_agent_pending_deadline_at:
          (hostAgentProjectHost?.pending_rollout as any)?.deadline_at ?? "",
        host_agent_last_automatic_rollback_target_version:
          (hostAgentProjectHost?.last_automatic_rollback as any)
            ?.target_version ?? "",
        host_agent_last_automatic_rollback_version:
          (hostAgentProjectHost?.last_automatic_rollback as any)
            ?.rollback_version ?? "",
        host_agent_last_automatic_rollback_started_at:
          (hostAgentProjectHost?.last_automatic_rollback as any)?.started_at ??
          "",
        host_agent_last_automatic_rollback_finished_at:
          (hostAgentProjectHost?.last_automatic_rollback as any)?.finished_at ??
          "",
        host_agent_last_automatic_rollback_reason:
          (hostAgentProjectHost?.last_automatic_rollback as any)?.reason ?? "",
      }),
    );
    console.log("");
    printNamedSection(
      "Configured Targets",
      formatRuntimeDeploymentRows(
        filterDeploymentsForComponent(data.configured, component, data),
      ),
    );
    printNamedSection(
      "Effective Targets",
      formatRuntimeDeploymentRows(
        filterDeploymentsForComponent(data.effective, component, data),
      ),
    );
    printNamedSection(
      "Observed Targets",
      formatObservedTargetRows(
        filterObservedTargetsForComponent(
          data.observed_targets,
          component,
          data,
        ),
      ),
    );
    printNamedSection(
      "Rollback Targets",
      formatRollbackTargetRows(
        filterRollbackTargetsForComponent(
          data.rollback_targets,
          component,
          data,
        ),
      ),
    );
  }
  const observationError = `${data.observation_error ?? ""}`.trim();
  if (observationError) {
    console.log(`Observation Error: ${observationError}`);
  }
}

export function registerHostCommand(
  program: Command,
  deps: HostCommandDeps,
): Command {
  const {
    withContext,
    listHosts,
    resolveHost,
    resolveHostTarget,
    normalizeHostProviderValue,
    summarizeHostCatalogEntries,
    emitProjectFileCatHumanContent,
    parseHostSoftwareArtifactsOption,
    parseHostSoftwareChannelsOption,
    waitForLro,
    ensureSyncKeyPair,
    resolveHostSshEndpoint,
    expandUserPath,
    parseHostMachineJson,
    parseOptionalPositiveInteger,
    inferRegionFromZone,
    HOST_CREATE_DISK_TYPES,
    HOST_CREATE_STORAGE_MODES,
    waitForHostCreateReady,
    resolveProject,
    hostListWithApiKey,
  } = deps;
  async function resolveHostForInformationalLookup(
    ctx: any,
    hostIdentifier: string,
    opts?: { routeHealth?: boolean },
  ) {
    try {
      const hosts = await listHosts(ctx, {
        include_deleted: true,
        admin_view: true,
        route_health: opts?.routeHealth === true,
      });
      const match = isValidUUID(hostIdentifier)
        ? hosts.find((host: any) => host.id === hostIdentifier)
        : hosts.find((host: any) => host.name === hostIdentifier);
      if (match) {
        return match;
      }
    } catch (err) {
      // Only the hub's exact admin_view refusal falls back to the account's
      // own and granted hosts; every other error propagates.
      if (!isAdminViewNotAuthorizedError(err)) {
        throw err;
      }
    }
    return await resolveHost(ctx, hostIdentifier, {
      include_deleted: true,
    });
  }
  const host = program.command("host").description("host operations");
  registerHostExamCommands({ hostCommand: host, deps });
  registerHostBootstrapUpdateCommand({ hostCommand: host, deps });

  host
    .command("list")
    .description("list hosts")
    .option("--include-deleted", "include deleted hosts")
    .option("--catalog", "include catalog-visible hosts")
    .option("--admin-view", "admin view")
    .option(
      "--route-health",
      "admin-only lightweight listing for route health checks",
    )
    .option("--limit <n>", "max rows", "500")
    .action(
      async (
        opts: {
          includeDeleted?: boolean;
          catalog?: boolean;
          adminView?: boolean;
          routeHealth?: boolean;
          limit?: string;
        },
        command: Command,
      ) => {
        if (await hostListWithApiKey?.(command, opts)) return;
        await withContext(command, "host list", async (ctx) => {
          const rows = await listHosts(ctx, {
            include_deleted: !!opts.includeDeleted,
            catalog: !!opts.catalog,
            admin_view: !!opts.adminView,
            route_health: !!opts.routeHealth,
          });
          const limitNum = Math.max(
            1,
            Math.min(10000, Number(opts.limit ?? "500") || 500),
          );
          return rows.slice(0, limitNum).map((row) => ({
            host_id: row.id,
            name: row.name,
            status: hostDisplayStatus(row),
            bay_id: row.bay_id ?? null,
            region: row.region ?? "",
            pricing_model: row.pricing_model ?? "on_demand",
            desired_pricing_model: row.desired_pricing_model ?? null,
            effective_pricing_model: row.effective_pricing_model ?? null,
            funding_mode: row.funding_mode ?? null,
            recovery_phase: row.recovery_phase ?? null,
            interruption_restore_policy:
              row.interruption_restore_policy ?? null,
            size: row.size ?? "",
            gpu: !!row.gpu,
            scope: row.scope ?? "",
            last_seen: row.last_seen ?? null,
            provider_instance_id: row.provider_instance_id ?? null,
            public_ip: row.public_ip ?? null,
            ssh_server: row.ssh_server ?? null,
            runtime_host_override_count:
              row.runtime_exception_summary?.host_override_count ?? 0,
            runtime_host_override_targets:
              row.runtime_exception_summary?.host_override_targets?.join(
                ", ",
              ) ?? "",
            project_host_auto_rollback_version:
              row.observed_host_agent?.project_host?.last_automatic_rollback
                ?.rollback_version ?? null,
            project_host_auto_rollback_finished_at:
              row.observed_host_agent?.project_host?.last_automatic_rollback
                ?.finished_at ?? null,
            ...(opts.adminView
              ? {
                  runtime_uid_mode: row.runtime_uid_mode ?? null,
                  oci_runtime: row.oci_runtime ?? null,
                }
              : {}),
          }));
        });
      },
    );

  host
    .command("catalog")
    .description("show cloud host catalog entries")
    .option(
      "--provider <provider>",
      "provider id: gcp, nebius, hyperstack, lambda, self-host",
      "gcp",
    )
    .option("--kind <kind...>", "filter catalog entries by kind")
    .option("--update", "refresh cloud catalog before fetching (admin only)")
    .action(
      async (
        opts: { provider?: string; kind?: string[]; update?: boolean },
        command: Command,
      ) => {
        await withContext(command, "host catalog", async (ctx) => {
          const provider = normalizeHostProviderValue(
            `${opts.provider ?? "gcp"}`,
          );
          if (opts.update) {
            await ctx.hub.hosts.updateCloudCatalog({ provider });
          }
          const catalog = await ctx.hub.hosts.getCatalog({ provider });
          const filteredEntries =
            opts.kind && opts.kind.length
              ? (catalog.entries ?? []).filter((entry) =>
                  opts.kind!.some(
                    (kind) =>
                      `${entry.kind ?? ""}`.trim().toLowerCase() ===
                      `${kind}`.trim().toLowerCase(),
                  ),
                )
              : (catalog.entries ?? []);
          if (ctx.globals.json || ctx.globals.output === "json") {
            return {
              ...catalog,
              entries: filteredEntries,
            };
          }
          return summarizeHostCatalogEntries(
            {
              ...catalog,
              entries: filteredEntries,
            },
            undefined,
          );
        });
      },
    );

  host
    .command("get <host>")
    .description("get one host by id or name")
    .option(
      "--route-health",
      "use admin-only lightweight host lookup for a route health probe",
    )
    .action(async (hostIdentifier: string, ...args: unknown[]) => {
      const command = args.at(-1) as Command;
      const opts = command.opts() as { routeHealth?: boolean };
      await withContext(command, "host get", async (ctx) => {
        const h = await resolveHostForInformationalLookup(ctx, hostIdentifier, {
          routeHealth: opts.routeHealth === true,
        });
        let runtime_status: HostGetRuntimeSummary | undefined;
        if (shouldLoadRuntimeStatusForHostGet(h)) {
          try {
            const runtimeDeploymentStatus =
              await ctx.hub.hosts.getHostRuntimeDeploymentStatus({
                id: h.id,
              });
            runtime_status = buildHostGetRuntimeSummary({
              host: h,
              status: runtimeDeploymentStatus,
            });
          } catch (err) {
            runtime_status = {
              targets: [],
              repair_state: {
                bootstrap_summary_status:
                  `${h?.bootstrap_lifecycle?.summary_status ?? ""}`.trim() ||
                  undefined,
                bootstrap_summary_message:
                  `${h?.bootstrap_lifecycle?.summary_message ?? ""}`.trim() ||
                  undefined,
                bootstrap_last_reconcile_result:
                  `${h?.bootstrap_lifecycle?.last_reconcile_result ?? ""}`.trim() ||
                  undefined,
                bootstrap_last_reconcile_finished_at:
                  `${h?.bootstrap_lifecycle?.last_reconcile_finished_at ?? ""}`.trim() ||
                  undefined,
                bootstrap_last_error:
                  `${h?.bootstrap_lifecycle?.last_error ?? ""}`.trim() ||
                  undefined,
              },
              fetch_error: `${(err as Error)?.message ?? err}`.trim(),
            };
          }
        }
        const result = {
          host_id: h.id,
          name: h.name,
          status: hostDisplayStatus(h),
          bay_id: h.bay_id ?? null,
          region: h.region ?? "",
          pricing_model: h.pricing_model ?? "on_demand",
          desired_pricing_model: h.desired_pricing_model ?? null,
          effective_pricing_model: h.effective_pricing_model ?? null,
          funding_mode: h.funding_mode ?? null,
          recovery_phase: h.recovery_phase ?? null,
          spot_recovery_state: h.spot_recovery_state ?? null,
          interruption_restore_policy: h.interruption_restore_policy ?? null,
          size: h.size ?? "",
          gpu: !!h.gpu,
          scope: h.scope ?? "",
          last_seen: h.last_seen ?? null,
          provider_instance_id: h.provider_instance_id ?? null,
          public_ip: h.public_ip ?? null,
          private_ip: h.private_ip ?? null,
          network_observed_at: h.network_observed_at ?? null,
          public_url: h.public_url ?? null,
          internal_url: h.internal_url ?? null,
          ssh_server: h.ssh_server ?? null,
          machine: h.machine ?? null,
          version: h.version ?? null,
          project_bundle_version: h.project_bundle_version ?? null,
          tools_version: h.tools_version ?? null,
          bootstrap: h.bootstrap ?? null,
          bootstrap_lifecycle: h.bootstrap_lifecycle ?? null,
          runtime_exception_summary: h.runtime_exception_summary ?? null,
          observed_host_agent: h.observed_host_agent ?? null,
          runtime_status: runtime_status ?? null,
        };
        if (!ctx.globals.json && ctx.globals.output !== "json") {
          emitHostGetHuman({
            host: result,
            runtime_status,
          });
          return null;
        }
        return result;
      });
    });

  host
    .command("where <host>")
    .description("show the bay for one host by id or name")
    .action(async (hostIdentifier: string, command: Command) => {
      await withContext(command, "host where", async (ctx) => {
        const h = await resolveHostForInformationalLookup(ctx, hostIdentifier);
        return await ctx.hub.system.getHostBay({
          host_id: h.id,
          include_deleted: true,
        });
      });
    });

  host
    .command("machine-type <host> <machine-type>")
    .description("change the provider machine type of a stopped host")
    .action(
      async (hostIdentifier: string, machineType: string, command: Command) => {
        await withContext(command, "host machine-type", async (ctx) => {
          const h = await resolveHost(ctx, hostIdentifier, {
            lookup: "admin-required",
          });
          const requestedMachineType = `${machineType}`.trim();
          if (!requestedMachineType) {
            throw new Error("machine type must not be empty");
          }
          const updated = await ctx.hub.hosts.updateHostMachine({
            id: h.id,
            machine_type: requestedMachineType,
          });
          return {
            host_id: updated.id,
            name: updated.name ?? h.name ?? null,
            status: updated.status ?? null,
            machine_type: updated.machine?.machine_type ?? updated.size ?? null,
            pricing_model: updated.pricing_model ?? null,
          };
        });
      },
    );

  host
    .command("disk-size <host> <disk-gb>")
    .description("grow a managed host's main disk and online filesystem")
    .action(
      async (hostIdentifier: string, diskGb: string, command: Command) => {
        await withContext(command, "host disk-size", async (ctx) => {
          const h = await resolveHost(ctx, hostIdentifier, {
            lookup: "admin-required",
          });
          const requestedDiskGb = parseOptionalPositiveInteger(
            diskGb,
            "disk-gb",
          );
          if (requestedDiskGb == null) {
            throw new Error("disk size must be a positive integer");
          }
          const updated = await ctx.hub.hosts.updateHostMachine({
            id: h.id,
            disk_gb: requestedDiskGb,
          });
          return {
            host_id: updated.id,
            name: updated.name ?? h.name ?? null,
            status: updated.status ?? null,
            disk_gb: updated.machine?.disk_gb ?? requestedDiskGb,
          };
        });
      },
    );

  host
    .command("funding-mode <host> <funding-mode>")
    .description(
      "change host funding (only live site-funded corrections may run without stopping)",
    )
    .action(
      async (hostIdentifier: string, fundingMode: string, command: Command) => {
        await withContext(command, "host funding-mode", async (ctx) => {
          const h = await resolveHost(ctx, hostIdentifier, {
            lookup: "admin-required",
          });
          const requestedFundingMode = `${fundingMode}`.trim().toLowerCase();
          if (!HOST_CREATE_FUNDING_MODES.has(requestedFundingMode)) {
            throw new Error(
              `funding mode must be one of: ${Array.from(HOST_CREATE_FUNDING_MODES).join(", ")}`,
            );
          }
          const updated = await ctx.hub.hosts.updateHostMachine({
            id: h.id,
            funding_mode: requestedFundingMode,
          });
          return {
            host_id: updated.id,
            name: updated.name ?? h.name ?? null,
            status: updated.status ?? null,
            funding_mode: updated.billing?.funding_mode ?? null,
          };
        });
      },
    );

  host
    .command("cloud-refresh <host>")
    .description("force cloud-provider reconciliation for one host")
    .option(
      "--confirm-missing",
      "run two immediate passes so a missing VM can cross the safe confirmation threshold",
    )
    .action(
      async (
        hostIdentifier: string,
        opts: { confirmMissing?: boolean },
        command: Command,
      ) => {
        await withContext(command, "host cloud-refresh", async (ctx) => {
          const h = await resolveHostForInformationalLookup(
            ctx,
            hostIdentifier,
          );
          return await ctx.hub.hosts.refreshHostCloudState({
            id: h.id,
            confirm_missing: !!opts.confirmMissing,
          });
        });
      },
    );

  host
    .command("cloud-orphans")
    .description("list provider VMs that are not owned by an active host row")
    .option(
      "--provider <provider>",
      "provider id: gcp, nebius, hyperstack, lambda",
      "gcp",
    )
    .action(async (opts: { provider?: string }, command: Command) => {
      await withContext(command, "host cloud-orphans", async (ctx) => {
        const provider = normalizeHostProviderValue(
          `${opts.provider ?? "gcp"}`,
        );
        return await ctx.hub.hosts.listHostCloudOrphans({ provider });
      });
    });

  host
    .command("ssh-trust <host>")
    .description("ensure the host trusts its owning bay SSH key")
    .action(async (hostIdentifier: string, command: Command) => {
      await withContext(command, "host ssh-trust", async (ctx) => {
        const h = await resolveHost(ctx, hostIdentifier);
        return await ctx.hub.hosts.ensureHostOwnerSshTrust({ id: h.id });
      });
    });

  host
    .command("rehome <host>")
    .description("change the bay that owns host control metadata")
    .requiredOption("--bay <bay_id>", "destination bay id")
    .option("--reason <text>", "operator-visible reason")
    .option("--campaign <id>", "batch/campaign identifier")
    .option("--yes", "confirm the host ownership rehome")
    .option(
      "--unsafe-rehome",
      "acknowledge host rehome can orphan or lose non-portable host-owned data",
      false,
    )
    .action(
      async (
        hostIdentifier: string,
        opts: {
          bay: string;
          reason?: string;
          campaign?: string;
          yes?: boolean;
          unsafeRehome?: boolean;
        },
        command: Command,
      ) => {
        await withContext(command, "host rehome", async (ctx) => {
          const h = await resolveHost(ctx, hostIdentifier);
          assertHostRehomeConfirmed({
            host_id: h.id,
            dest_bay_id: opts.bay,
            yes: !!opts.yes,
            unsafeRehome: !!opts.unsafeRehome,
          });
          return await ctx.hub.hosts.rehomeHost({
            id: h.id,
            dest_bay_id: opts.bay,
            reason: opts.reason,
            campaign_id: opts.campaign,
          });
        });
      },
    );

  host
    .command("rehome-status")
    .description("show a host rehome operation")
    .requiredOption("--op-id <uuid>", "host rehome operation id")
    .action(async (opts: { opId: string }, command: Command) => {
      await withContext(command, "host rehome-status", async (ctx) => {
        const op = await ctx.hub.hosts.getHostRehomeOperation({
          op_id: opts.opId,
        });
        if (!op) {
          throw new Error(`host rehome operation ${opts.opId} not found`);
        }
        return op;
      });
    });

  host
    .command("rehome-reconcile")
    .description("retry/resume a host rehome operation")
    .requiredOption("--op-id <uuid>", "host rehome operation id")
    .action(async (opts: { opId: string }, command: Command) => {
      await withContext(command, "host rehome-reconcile", async (ctx) => {
        return await ctx.hub.hosts.reconcileHostRehome({
          op_id: opts.opId,
        });
      });
    });

  host
    .command("bootstrap-status <host>")
    .description("show desired vs installed bootstrap/tool lifecycle state")
    .action(async (hostIdentifier: string, command: Command) => {
      await withContext(command, "host bootstrap-status", async (ctx) => {
        // A real host row from the admin list, or an error: there is never
        // output for a host that was not read.
        const h = await resolveHost(ctx, hostIdentifier, {
          lookup: "admin-required",
        });
        const lifecycle = h.bootstrap_lifecycle ?? null;
        const result = {
          host_id: h.id,
          name: h.name,
          status: h.status ?? "",
          status_observed: `${h.status ?? ""}` !== "",
          bootstrap: h.bootstrap ?? null,
          bootstrap_lifecycle: lifecycle,
          lifecycle_observed: lifecycle != null,
          ...(lifecycle == null
            ? { absent_reason: HOST_BOOTSTRAP_LIFECYCLE_ABSENT_REASON }
            : {}),
        };
        if (!ctx.globals.json && ctx.globals.output !== "json") {
          return {
            ...result,
            bootstrap_lifecycle:
              lifecycle ?? `absent (${HOST_BOOTSTRAP_LIFECYCLE_ABSENT_REASON})`,
          };
        }
        return result;
      });
    });

  host
    .command("rootfs <host>")
    .description("show cached RootFS images on a host")
    .action(async (hostIdentifier: string, command: Command) => {
      await withContext(command, "host rootfs", async (ctx) => {
        const h = await resolveHost(ctx, hostIdentifier);
        const rows = await ctx.hub.hosts.listHostRootfsImages({
          id: h.id,
        });
        const summary = {
          total: rows.length,
          total_size_bytes: rows.reduce(
            (sum, row) => sum + (Number(row?.size_bytes ?? 0) || 0),
            0,
          ),
          total_project_references: rows.reduce(
            (sum, row) => sum + (Number(row?.project_count ?? 0) || 0),
            0,
          ),
          total_running_references: rows.reduce(
            (sum, row) => sum + (Number(row?.running_project_count ?? 0) || 0),
            0,
          ),
          gc_eligible: rows.filter((row) => row?.host_gc_eligible).length,
        };
        if (!ctx.globals.json && ctx.globals.output !== "json") {
          console.log(`Host ID: ${h.id}`);
          if (`${h.name ?? ""}`.trim()) {
            console.log(`Name: ${h.name}`);
          }
          console.log("");
          printNamedSection("Summary", [
            {
              cached_images: summary.total,
              total_size: formatBytesValue(summary.total_size_bytes),
              project_references: summary.total_project_references,
              running_references: summary.total_running_references,
              gc_eligible: summary.gc_eligible,
            },
          ]);
          printNamedSection("RootFS Cache", formatHostRootfsRows(rows));
          return;
        }
        return {
          host_id: h.id,
          name: h.name,
          rows,
          summary,
        };
      });
    });

  const scratch = host
    .command("scratch")
    .description("manage a host shared /scratch disk");

  scratch
    .command("get <host>")
    .description("show host shared /scratch disk configuration")
    .action(async (hostIdentifier: string, command: Command) => {
      await withContext(command, "host scratch get", async (ctx) => {
        const h = await resolveHostForInformationalLookup(ctx, hostIdentifier);
        return sharedScratchSummary(h);
      });
    });

  scratch
    .command("set <host>")
    .description("create or grow a host shared /scratch disk")
    .requiredOption("--size-gb <gb>", "shared scratch disk size in GB")
    .option(
      "--browser-id <id>",
      "browser session id for fresh-auth checks; defaults to COCALC_BROWSER_ID",
    )
    .option(
      "--type <type>",
      "disk type: ssd|balanced|ssd_io_m3 (only used when creating scratch)",
    )
    .action(
      async (
        hostIdentifier: string,
        opts: { sizeGb: string; type?: string; browserId?: string },
        command: Command,
      ) => {
        await withContext(command, "host scratch set", async (ctx) => {
          const h = await resolveHost(ctx, hostIdentifier, {
            include_deleted: true,
            lookup: "admin-required",
          });
          const sizeGb = parseOptionalPositiveInteger(opts.sizeGb, "--size-gb");
          if (sizeGb == null) {
            throw new Error("--size-gb is required");
          }
          const diskType = `${opts.type ?? ""}`.trim().toLowerCase();
          if (diskType && !HOST_SHARED_SCRATCH_DISK_TYPES.has(diskType)) {
            throw new Error(
              `--type must be one of: ${Array.from(HOST_SHARED_SCRATCH_DISK_TYPES).join(", ")}`,
            );
          }
          const currentSize = Number(h?.machine?.shared_disk_gb ?? 0);
          const normalizedSizeGb = normalizeSharedScratchSizeForHost(h, sizeGb);
          const browserId =
            `${opts.browserId ?? process.env.COCALC_BROWSER_ID ?? ""}`.trim();
          const payload: Record<string, any> = {
            shared_disk_gb: normalizedSizeGb,
            timeout: HOST_SHARED_SCRATCH_RPC_TIMEOUT_MS,
          };
          if (browserId) {
            payload.browser_id = browserId;
          }
          if (diskType && !(Number.isFinite(currentSize) && currentSize > 0)) {
            payload.shared_disk_type = diskType;
          }
          const updated = await ctx.hub.hosts.updateHostMachine({
            id: h.id,
            ...payload,
          });
          return {
            ...sharedScratchSummary(updated),
            requested_shared_disk_gb: sizeGb,
            normalized_shared_disk_gb: normalizedSizeGb,
          };
        });
      },
    );

  scratch
    .command("delete <host>")
    .description("delete a host shared /scratch disk and all data on it")
    .option("--yes", "confirm destructive delete")
    .option(
      "--browser-id <id>",
      "browser session id for fresh-auth checks; defaults to COCALC_BROWSER_ID",
    )
    .action(
      async (
        hostIdentifier: string,
        opts: { yes?: boolean; browserId?: string },
        command: Command,
      ) => {
        await withContext(command, "host scratch delete", async (ctx) => {
          const h = await resolveHost(ctx, hostIdentifier, {
            include_deleted: true,
            lookup: "admin-required",
          });
          if (!opts.yes) {
            throw new Error(
              `refusing to delete shared scratch for '${h.id}' without --yes`,
            );
          }
          const browserId =
            `${opts.browserId ?? process.env.COCALC_BROWSER_ID ?? ""}`.trim();
          const updated = await ctx.hub.hosts.updateHostMachine({
            id: h.id,
            delete_shared_scratch: true,
            timeout: HOST_SHARED_SCRATCH_RPC_TIMEOUT_MS,
            ...(browserId ? { browser_id: browserId } : undefined),
          });
          return {
            host_id: updated.id,
            name: updated.name ?? "",
            deleted_shared_scratch: true,
            shared_disk_gb: updated.machine?.shared_disk_gb ?? null,
            shared_disk_type: readSharedScratchDiskType(updated) || null,
          };
        });
      },
    );

  host
    .command("projects-count")
    .description("count running projects across visible running hosts")
    .option("--parallel <n>", "parallel host summary requests", "4")
    .option("--by-host", "show the per-host project counts")
    .action(
      async (
        opts: {
          parallel?: string;
          byHost?: boolean;
        },
        command: Command,
      ) => {
        await withContext(command, "host projects-count", async (ctx) => {
          const parallel = Math.min(
            32,
            parseOptionalPositiveInteger(opts.parallel, "--parallel") ?? 4,
          );
          const hosts = (
            await listHosts(ctx, {
              include_deleted: false,
              admin_view: true,
            })
          ).filter((host: any) => {
            const status = `${host.status ?? ""}`.trim().toLowerCase();
            return status === "running" || status === "active";
          });
          const rows: Array<Record<string, unknown>> = new Array(hosts.length);
          let nextIndex = 0;
          const workerCount = Math.min(parallel, hosts.length);
          await Promise.all(
            Array.from({ length: workerCount }, async () => {
              while (true) {
                const index = nextIndex++;
                if (index >= hosts.length) {
                  return;
                }
                const host = hosts[index];
                const result = await ctx.hub.hosts.listHostProjects({
                  id: host.id,
                  limit: 1,
                  state_filter: "running",
                });
                const running = Number(result.summary?.running ?? 0);
                if (!Number.isFinite(running) || running < 0) {
                  throw new Error(
                    `host '${host.id}' returned an invalid running project count`,
                  );
                }
                rows[index] = {
                  host_id: host.id,
                  name: host.name ?? "",
                  status: host.status ?? "",
                  funding_mode: host.funding_mode ?? "",
                  running_projects: running,
                };
              }
            }),
          );
          rows.sort((a, b) => {
            const countDifference =
              Number(b.running_projects ?? 0) - Number(a.running_projects ?? 0);
            if (countDifference !== 0) {
              return countDifference;
            }
            return `${a.name || a.host_id}`.localeCompare(
              `${b.name || b.host_id}`,
            );
          });
          const runningProjects = rows.reduce(
            (total, row) => total + Number(row.running_projects ?? 0),
            0,
          );
          if (!ctx.globals.json && ctx.globals.output !== "json") {
            console.log(
              `Running projects: ${runningProjects.toLocaleString("en-US")}`,
            );
            console.log(
              `Running hosts: ${rows.length.toLocaleString("en-US")}`,
            );
            if (opts.byHost) {
              console.log("");
              printNamedSection("Hosts", rows);
            }
            return null;
          }
          return {
            running_projects: runningProjects,
            running_hosts: rows.length,
            hosts: rows,
          };
        });
      },
    );

  host
    .command("persistence [host]")
    .description("show project-host persistence memory and stream diagnostics")
    .action(async (hostIdentifier: string | undefined, command: Command) => {
      await withContext(command, "host persistence", async (ctx) => {
        const hosts = hostIdentifier
          ? [await resolveHost(ctx, hostIdentifier)]
          : (
              await listHosts(ctx, {
                include_deleted: false,
                admin_view: true,
              })
            ).filter((host: any) => {
              const status = `${host.status ?? ""}`.trim().toLowerCase();
              return status === "running" || status === "active";
            });
        const rows = hosts.map(hostConatPersistRow).sort((left, right) => {
          const rssDifference =
            Number(right.rss_bytes ?? -1) - Number(left.rss_bytes ?? -1);
          if (rssDifference !== 0) return rssDifference;
          return `${left.name || left.host_id}`.localeCompare(
            `${right.name || right.host_id}`,
          );
        });
        const reporting = rows.filter((row) => row.available === true);
        const summary = {
          hosts: rows.length,
          reporting: reporting.length,
          unavailable: rows.length - reporting.length,
          total_rss_bytes: reporting.reduce(
            (total, row) => total + Number(row.rss_bytes ?? 0),
            0,
          ),
          total_open_streams: reporting.reduce(
            (total, row) => total + Number(row.open_streams ?? 0),
            0,
          ),
          total_file_bytes: reporting.reduce(
            (total, row) =>
              total + Number(row.maintenance_present_file_bytes ?? 0),
            0,
          ),
          total_wal_bytes: reporting.reduce(
            (total, row) =>
              total + Number(row.maintenance_present_wal_bytes ?? 0),
            0,
          ),
          max_rss_bytes: reporting.reduce(
            (maximum, row) => Math.max(maximum, Number(row.rss_bytes ?? 0)),
            0,
          ),
          max_open_streams: reporting.reduce(
            (maximum, row) => Math.max(maximum, Number(row.open_streams ?? 0)),
            0,
          ),
        };
        if (!ctx.globals.json && ctx.globals.output !== "json") {
          printNamedSection("Summary", [
            {
              hosts: summary.hosts,
              reporting: summary.reporting,
              unavailable: summary.unavailable,
              total_rss: formatBytesValue(summary.total_rss_bytes),
              total_streams: summary.total_open_streams,
              sqlite_files: formatBytesValue(summary.total_file_bytes),
              sqlite_wal: formatBytesValue(summary.total_wal_bytes),
              max_rss: formatBytesValue(summary.max_rss_bytes),
              max_streams: summary.max_open_streams,
            },
          ]);
          printNamedSection("Persistence", formatHostConatPersistRows(rows));
          return null;
        }
        return { summary, hosts: rows };
      });
    });

  host
    .command("projects <host>")
    .description("list projects assigned to a host (running only by default)")
    .option("--limit <limit>", "max rows to return", "50")
    .option("--cursor <cursor>", "pagination cursor from a previous response")
    .option("--all", "show all assigned projects")
    .option(
      "--state <state>",
      "project state bucket: all, running, stopped, unprovisioned",
    )
    .option(
      "--status <status>",
      "exact raw project state filter, e.g. opened, running, off",
    )
    .option(
      "--risk-only",
      "show only projects that are running or currently need backup attention",
    )
    .action(
      async (
        hostIdentifier: string,
        opts: {
          limit?: string;
          cursor?: string;
          all?: boolean;
          state?: string;
          status?: string;
          riskOnly?: boolean;
        },
        command: Command,
      ) => {
        await withContext(command, "host projects", async (ctx) => {
          const h = await resolveHost(ctx, hostIdentifier);
          const limit =
            parseOptionalPositiveInteger(opts.limit, "--limit") ?? 50;
          const state_filter = parseHostProjectsStateFilter(opts);
          const result = await ctx.hub.hosts.listHostProjects({
            id: h.id,
            limit,
            cursor: `${opts.cursor ?? ""}`.trim() || undefined,
            risk_only: !!opts.riskOnly,
            state_filter,
            project_state: `${opts.status ?? ""}`.trim() || undefined,
          });
          if (!ctx.globals.json && ctx.globals.output !== "json") {
            console.log(`Host ID: ${h.id}`);
            if (`${h.name ?? ""}`.trim()) {
              console.log(`Name: ${h.name}`);
            }
            console.log("");
            printNamedSection(
              "Summary",
              formatFieldValueRows({
                total: result.summary?.total ?? 0,
                provisioned: result.summary?.provisioned ?? 0,
                running: result.summary?.running ?? 0,
                provisioned_up_to_date:
                  result.summary?.provisioned_up_to_date ?? 0,
                provisioned_needs_backup:
                  result.summary?.provisioned_needs_backup ?? 0,
                state_filter,
                status_filter: `${opts.status ?? ""}`.trim() || "",
                host_last_seen: result.host_last_seen ?? "",
                next_cursor: result.next_cursor ?? "",
              }),
            );
            printNamedSection("Projects", result.rows ?? []);
            return null;
          }
          return {
            host_id: h.id,
            name: h.name,
            rows: result.rows,
            summary: result.summary,
            state_filter,
            project_state: `${opts.status ?? ""}`.trim() || undefined,
            next_cursor: result.next_cursor,
            host_last_seen: result.host_last_seen,
          };
        });
      },
    );

  async function runHostProjectsActionCommand(
    action: "stop" | "restart",
    hostIdentifier: string,
    opts: {
      state?: string;
      status?: string;
      freeOnly?: boolean;
      parallel?: string;
      wait?: boolean;
    },
    command: Command,
  ) {
    await withContext(command, `host projects-${action}`, async (ctx) => {
      const h = await resolveHostTarget(ctx, hostIdentifier);
      const { state_filter, project_state } = parseHostProjectsActionFilter(
        opts,
        action,
      );
      const parallel =
        parseOptionalPositiveInteger(opts.parallel, "--parallel") ?? undefined;
      const op =
        action === "stop"
          ? await ctx.hub.hosts.stopHostProjects({
              id: h.id,
              state_filter,
              project_state,
              free_only: !!opts.freeOnly,
              parallel,
            })
          : await ctx.hub.hosts.restartHostProjects({
              id: h.id,
              state_filter,
              project_state,
              parallel,
            });

      if (!opts.wait) {
        return {
          host_id: h.id,
          op_id: op.op_id,
          action,
          status: "queued",
          state_filter,
          project_state,
          free_only: !!opts.freeOnly,
        };
      }

      const summary = await waitForLro(ctx, op.op_id, {
        timeoutMs: ctx.timeoutMs,
        pollMs: ctx.pollMs,
        scope: { type: "host", id: h.id },
      });
      if (summary.timedOut) {
        throw new Error(
          `timeout waiting for ${action} op ${op.op_id}; last status=${summary.status}`,
        );
      }
      if (summary.status !== "succeeded") {
        throw new Error(
          `${action} failed: status=${summary.status} error=${summary.error ?? "unknown"}`,
        );
      }
      return {
        host_id: h.id,
        op_id: op.op_id,
        action,
        status: summary.status,
        ...(summary.result ?? {}),
      };
    });
  }

  async function runHostProjectsBackupCommand(
    hostIdentifier: string,
    opts: {
      parallel?: string;
      wait?: boolean;
    },
    command: Command,
  ) {
    await withContext(command, "host projects-backup", async (ctx) => {
      const h = await resolveHostTarget(ctx, hostIdentifier);
      const parallel =
        parseOptionalPositiveInteger(opts.parallel, "--parallel") ?? undefined;
      const op = await ctx.hub.hosts.backupHostProjects({
        id: h.id,
        parallel,
      });

      if (!opts.wait) {
        return {
          host_id: h.id,
          op_id: op.op_id,
          status: "queued",
          parallel,
        };
      }

      const summary = await waitForLro(ctx, op.op_id, {
        timeoutMs: ctx.timeoutMs,
        pollMs: ctx.pollMs,
        scope: { type: "host", id: h.id },
        onUpdate: createHostLroProgressReporter(ctx, {
          host_id: h.id,
          name: h.name,
          op_id: op.op_id,
        }),
      });
      if (summary.timedOut) {
        throw new Error(
          `timeout waiting for backup op ${op.op_id}; last status=${summary.status}`,
        );
      }
      if (summary.status !== "succeeded") {
        throw new Error(
          `backup failed: status=${summary.status} error=${summary.error ?? "unknown"}`,
        );
      }
      return {
        host_id: h.id,
        op_id: op.op_id,
        status: summary.status,
        ...(summary.result ?? {}),
      };
    });
  }

  // After a successful --wait that touched acp-worker, report whether the
  // desired worker is running. Best effort: a failed status read only omits
  // the report, it never fails the command.
  async function acpWorkerReportAfterWait(
    ctx: any,
    host_id: string,
  ): Promise<Record<string, unknown>> {
    try {
      const status = await ctx.hub.hosts.getHostRuntimeDeploymentStatus({
        id: host_id,
      });
      const acpWorker = acpWorkerVersionsFromDeployStatus(status ?? {});
      return acpWorker
        ? { acp_worker: acpWorker, acp_worker_rollout: acpWorker.summary }
        : {};
    } catch {
      return {};
    }
  }

  async function runManagedComponentRolloutCommand(
    contextLabel: string,
    hostIdentifier: string,
    opts: {
      component?: string[];
      reason?: string;
      wait?: boolean;
      preserveDesiredState?: boolean;
    },
    command: Command,
  ) {
    await withContext(command, contextLabel, async (ctx) => {
      const host = await resolveHostTarget(ctx, hostIdentifier);
      const components = parseManagedComponentKindsOption(opts.component);
      const desiredVersion = opts.preserveDesiredState
        ? desiredManagedComponentRestartVersion({
            status: await ctx.hub.hosts.getHostRuntimeDeploymentStatus({
              id: host.id,
            }),
            components,
          })
        : undefined;
      const op = await ctx.hub.hosts.rolloutHostManagedComponents({
        id: host.id,
        components,
        desired_version: desiredVersion,
        record_runtime_deployments: opts.preserveDesiredState ? false : true,
        reason: `${opts.reason ?? ""}`.trim() || undefined,
      });
      if (!opts.wait) {
        return {
          host_id: host.id,
          op_id: op.op_id,
          status: "queued",
          components,
        };
      }
      const summary = await waitForLro(ctx, op.op_id, {
        timeoutMs: ctx.timeoutMs,
        pollMs: ctx.pollMs,
        scope: { type: "host", id: host.id },
        onUpdate: createHostLroProgressReporter(ctx, {
          host_id: host.id,
          name: host.name,
          op_id: op.op_id,
        }),
      });
      if (summary.timedOut) {
        throw new Error(
          `${host.name ?? host.id}: timed out (op=${op.op_id}, last_status=${summary.status})`,
        );
      }
      if (summary.status !== "succeeded") {
        throw new Error(
          `${host.name ?? host.id}: status=${summary.status} error=${summary.error ?? "unknown"}`,
        );
      }
      return {
        host_id: host.id,
        op_id: op.op_id,
        status: summary.status,
        components,
        ...(components.includes("acp-worker")
          ? await acpWorkerReportAfterWait(ctx, host.id)
          : {}),
      };
    });
  }

  host
    .command("projects-backup <host>")
    .description(
      "backup projects on one host (skips unprovisioned and up-to-date projects)",
    )
    .option("--parallel <n>", "maximum project backups to run in parallel")
    .option("--wait", "wait for completion")
    .action(
      async (
        hostIdentifier: string,
        opts: {
          parallel?: string;
          wait?: boolean;
        },
        command: Command,
      ) => await runHostProjectsBackupCommand(hostIdentifier, opts, command),
    );

  host
    .command("projects-stop <host>")
    .description("stop projects on one host (running and starting by default)")
    .option(
      "--state <state>",
      "target bucket: running or all (default: running)",
    )
    .option(
      "--status <status>",
      "target one exact raw project status instead of the default running bucket",
    )
    .option(
      "--free-only",
      "stop only projects with zero shared-compute priority",
    )
    .option("--parallel <n>", "maximum projects to act on in parallel")
    .option("--wait", "wait for completion")
    .action(
      async (
        hostIdentifier: string,
        opts: {
          state?: string;
          status?: string;
          freeOnly?: boolean;
          parallel?: string;
          wait?: boolean;
        },
        command: Command,
      ) =>
        await runHostProjectsActionCommand(
          "stop",
          hostIdentifier,
          opts,
          command,
        ),
    );

  host
    .command("projects-restart <host>")
    .description(
      "restart projects on one host (running and starting by default)",
    )
    .option(
      "--state <state>",
      "target bucket: running or all (default: running)",
    )
    .option(
      "--status <status>",
      "target one exact raw project status instead of the default running bucket",
    )
    .option("--parallel <n>", "maximum projects to act on in parallel")
    .option("--wait", "wait for completion")
    .action(
      async (
        hostIdentifier: string,
        opts: {
          state?: string;
          status?: string;
          parallel?: string;
          wait?: boolean;
        },
        command: Command,
      ) =>
        await runHostProjectsActionCommand(
          "restart",
          hostIdentifier,
          opts,
          command,
        ),
    );

  host
    .command("metrics <host>")
    .description("show current and recent host metrics")
    .option("--window <window>", "history window: 30m, 1h, 24h", "1h")
    .option("--points <n>", "maximum history points", "60")
    .action(
      async (
        hostIdentifier: string,
        opts: { window?: string; points?: string },
        command: Command,
      ) => {
        await withContext(command, "host metrics", async (ctx) => {
          const h = await resolveHost(ctx, hostIdentifier);
          const max_points = Math.max(
            1,
            Math.min(1440, Number(opts.points ?? "60") || 60),
          );
          const history = await ctx.hub.hosts.getHostMetricsHistory({
            id: h.id,
            window_minutes: parseMetricsWindowMinutes(opts.window),
            max_points,
          });
          return {
            host_id: h.id,
            name: h.name,
            current: h.metrics?.current ?? null,
            history,
            derived: history?.derived ?? null,
          };
        });
      },
    );

  host
    .command("logs <host>")
    .description("tail recent project-host runtime component logs")
    .option("--tail <n>", "number of log lines", "200")
    .option(
      "--source <source>",
      `log source: ${[...HOST_RUNTIME_LOG_SOURCES, "all"].join(", ")}`,
    )
    .option("--all", "fetch all common project-host runtime log sources")
    .action(
      async (
        hostIdentifier: string,
        opts: { tail?: string; source?: string; all?: boolean },
        command: Command,
      ) => {
        await withContext(command, "host logs", async (ctx) => {
          const h = await resolveHostTarget(ctx, hostIdentifier);
          const lines = Number(opts.tail ?? "200");
          const sourceRaw = `${opts.source ?? ""}`.trim();
          const fetchAll = opts.all || sourceRaw === "all";
          if (!Number.isFinite(lines) || lines <= 0) {
            throw new Error("--tail must be a positive integer");
          }
          if (fetchAll && sourceRaw && sourceRaw !== "all") {
            throw new Error("use either --source <source> or --all");
          }
          if (
            !fetchAll &&
            sourceRaw &&
            !HOST_RUNTIME_LOG_SOURCES_SET.has(sourceRaw)
          ) {
            throw new Error(
              `--source must be one of: ${[...HOST_RUNTIME_LOG_SOURCES, "all"].join(", ")}`,
            );
          }
          const requestedSources = (
            fetchAll
              ? [...HOST_RUNTIME_LOG_SOURCES]
              : [sourceRaw || "project-host"]
          ) as HostRuntimeLogSource[];
          const logs: HostRuntimeLogRow[] = [];
          for (const source of requestedSources) {
            try {
              const log = (await ctx.hub.hosts.getHostRuntimeLog({
                id: h.id,
                lines: Math.floor(lines),
                source,
              })) as HostRuntimeLogRow;
              logs.push({
                ...log,
                requested_source: source,
              });
            } catch (err) {
              if (!fetchAll) throw err;
              logs.push({
                host_id: h.id,
                source,
                requested_source: source,
                lines: Math.floor(lines),
                text: "",
                error: `${err}`,
              });
            }
          }
          if (!ctx.globals.json && ctx.globals.output !== "json") {
            if (!fetchAll) {
              emitProjectFileCatHumanContent(logs[0]?.text ?? "");
              return null;
            }
            printHostRuntimeLogsHuman(emitProjectFileCatHumanContent, logs);
            return null;
          }
          if (!fetchAll) {
            return logs[0];
          }
          return {
            host_id: h.id,
            name: h.name,
            lines: Math.floor(lines),
            requested_sources: requestedSources,
            logs,
          } satisfies HostRuntimeLogsRow;
        });
      },
    );

  host
    .command("versions")
    .description(
      "show available software versions (latest plus source-published history)",
    )
    .option(
      "--artifact <artifact...>",
      "artifact(s): project-host, container-runtime, project, tools, bootstrap-environment (container-runtime is explicit-only)",
    )
    .option(
      "--channel <channel...>",
      "channel(s): latest, staging (default: latest)",
    )
    .option("--limit <n>", "max versions per artifact/channel", "10")
    .option(
      "--hub-source",
      "use this CoCalc site's /software endpoint as base URL",
    )
    .option("--base-url <url>", "software base url override")
    .option("--os <os>", "target OS: linux or darwin", "linux")
    .option("--arch <arch>", "target arch: amd64 or arm64", "amd64")
    .action(
      async (
        opts: {
          artifact?: string[];
          channel?: string[];
          limit?: string;
          hubSource?: boolean;
          baseUrl?: string;
          os?: string;
          arch?: string;
        },
        command: Command,
      ) => {
        await withContext(command, "host versions", async (ctx) => {
          const artifacts = parseHostSoftwareArtifactsOption(opts.artifact);
          const channels = parseHostSoftwareChannelsOption(opts.channel);
          const osValue = `${opts.os ?? "linux"}`.trim().toLowerCase();
          if (osValue !== "linux" && osValue !== "darwin") {
            throw new Error("--os must be one of: linux, darwin");
          }
          const archValue = `${opts.arch ?? "amd64"}`.trim().toLowerCase();
          if (archValue !== "amd64" && archValue !== "arm64") {
            throw new Error("--arch must be one of: amd64, arm64");
          }
          const limit = Number(opts.limit ?? "10");
          if (!Number.isFinite(limit) || limit <= 0) {
            throw new Error("--limit must be a positive integer");
          }
          if (opts.baseUrl && opts.hubSource) {
            throw new Error("use either --base-url or --hub-source, not both");
          }
          const baseUrl = opts.hubSource
            ? `${ctx.apiBaseUrl.replace(/\/+$/, "")}/software`
            : opts.baseUrl;
          const rows = (await ctx.hub.hosts.listHostSoftwareVersions({
            base_url: baseUrl,
            artifacts,
            channels,
            os: osValue,
            arch: archValue,
            history_limit: Math.floor(limit),
          })) as HostSoftwareVersionRow[];
          if (!ctx.globals.json && ctx.globals.output !== "json") {
            return rows.map(({ sha256: _sha256, ...rest }) => rest);
          }
          return rows;
        });
      },
    );

  host
    .command("upgrade [host]")
    .description("upgrade host software")
    .option(
      "--artifact <artifact...>",
      "artifact(s): project-host, container-runtime, project, tools, bootstrap-environment (container-runtime is explicit-only)",
    )
    .option("--channel <channel>", "channel: latest or staging", "latest")
    .option(
      "--artifact-version <version>",
      "explicit artifact version (overrides channel)",
    )
    .option(
      "--hub-source",
      "use this CoCalc site's /software endpoint as base URL",
    )
    .option("--base-url <url>", "software base url override")
    .option("--all-online", "upgrade all online hosts")
    .option(
      "--align-runtime-stack",
      "also align project-host, conat-router, conat-persist, and acp-worker to the selected project-host build",
    )
    .option(
      "--preserve-desired-state",
      "install artifacts without creating or updating host-scoped deployment overrides",
    )
    .option("--wait", "wait for completion")
    .addHelpText(
      "after",
      `
By default, \`project-host\` upgrades preserve the existing low-disruption
lifecycle: the host picks up the new project-host artifact, but managed
components such as \`conat-router\`, \`conat-persist\`, and \`acp-worker\`
continue running until you explicitly roll them.

Use \`--align-runtime-stack\` when you intentionally want the upgrade request
to make the host fully match a selected project-host build. That also records
the matching desired versions for \`project-host\`, \`conat-router\`,
\`conat-persist\`, and \`acp-worker\`.

A host running a newer project-host with older project/tools bundles is
also a supported state.

${ACP_WORKER_WAIT_HELP}

Use \`--preserve-desired-state\` for a fleet operation that has already set
the global desired version. The artifacts are installed without creating
temporary host overrides. With \`--all-online\`, hosts that already override a
selected artifact are skipped so their exceptions remain effective.

Examples:
  cocalc host upgrade my-project-host --artifact project-host --hub-source --wait
  cocalc host upgrade my-project-host --artifact project-host --align-runtime-stack --hub-source --wait
  cocalc host upgrade my-project-host --artifact project-host project tools --align-runtime-stack --hub-source --wait
`,
    )
    .action(
      async (
        hostIdentifier: string | undefined,
        opts: {
          artifact?: string[];
          channel?: string;
          artifactVersion?: string;
          hubSource?: boolean;
          baseUrl?: string;
          allOnline?: boolean;
          alignRuntimeStack?: boolean;
          preserveDesiredState?: boolean;
          wait?: boolean;
        },
        command: Command,
      ) => {
        await withContext(command, "host upgrade", async (ctx) => {
          if (hostIdentifier && opts.allOnline) {
            throw new Error("use either <host> or --all-online, not both");
          }
          if (!hostIdentifier && !opts.allOnline) {
            throw new Error("specify <host> or use --all-online");
          }
          const artifacts = parseHostSoftwareArtifactsOption(opts.artifact);
          const channelRaw = `${opts.channel ?? "latest"}`.trim().toLowerCase();
          const channel: HostSoftwareChannel =
            channelRaw === "staging" ? "staging" : "latest";
          if (channelRaw !== "latest" && channelRaw !== "staging") {
            throw new Error("--channel must be one of: latest, staging");
          }
          const version = `${opts.artifactVersion ?? ""}`.trim() || undefined;
          if (opts.baseUrl && opts.hubSource) {
            throw new Error("use either --base-url or --hub-source, not both");
          }
          const baseUrl = opts.hubSource
            ? `${ctx.apiBaseUrl.replace(/\/+$/, "")}/software`
            : opts.baseUrl;
          const targets = artifacts.map((artifact) => ({
            artifact,
            ...(version ? { version } : { channel }),
          }));
          const candidateHosts = opts.allOnline
            ? (
                (await listHosts(ctx, {
                  include_deleted: false,
                  catalog: false,
                  admin_view: true,
                })) as HostRow[]
              ).filter(isHostOnlineForUpgrade)
            : [await resolveHost(ctx, hostIdentifier)];
          const excludedOverrideHosts =
            opts.allOnline && opts.preserveDesiredState
              ? candidateHosts.filter((host) =>
                  hostOverridesUpgradeArtifact({ host, artifacts }),
                )
              : [];
          const hosts = candidateHosts.filter(
            (host) =>
              !excludedOverrideHosts.some(
                (excluded) => excluded.id === host.id,
              ),
          );
          const excludedOverrideResult = excludedOverrideHosts.length
            ? {
                excluded_override_hosts: excludedOverrideHosts.map((host) => ({
                  host_id: host.id,
                  name: host.name,
                })),
              }
            : {};

          if (hosts.length === 0) {
            return {
              status: "skipped",
              reason: excludedOverrideHosts.length
                ? "all online hosts have matching deployment overrides"
                : "no online hosts matched",
              targets,
              hosts: [],
              ...excludedOverrideResult,
            };
          }

          const queued = await Promise.all(
            hosts.map(async (h) => {
              const op = await ctx.hub.hosts.upgradeHostSoftware({
                id: h.id,
                targets,
                base_url: baseUrl,
                align_runtime_stack: !!opts.alignRuntimeStack,
                ...(opts.preserveDesiredState
                  ? { record_runtime_deployments: false }
                  : {}),
              });
              return {
                host_id: h.id,
                name: h.name,
                op_id: op.op_id,
                status: "queued",
              };
            }),
          );

          if (!opts.wait) {
            if (queued.length === 1) {
              return {
                host_id: queued[0].host_id,
                op_id: queued[0].op_id,
                status: queued[0].status,
                targets,
                ...excludedOverrideResult,
              };
            }
            return {
              status: "queued",
              count: queued.length,
              targets,
              hosts: queued,
              ...excludedOverrideResult,
            };
          }

          const waited = await Promise.all(
            queued.map(async (entry) => {
              const summary = await waitForLro(ctx, entry.op_id, {
                timeoutMs: ctx.timeoutMs,
                pollMs: ctx.pollMs,
                scope: { type: "host", id: entry.host_id },
                onUpdate: createHostLroProgressReporter(ctx, entry),
              });
              return {
                ...entry,
                status: summary.status,
                timed_out: !!summary.timedOut,
                error: summary.error ?? undefined,
              };
            }),
          );

          const failures = waited.filter(
            (entry) => entry.timed_out || entry.status !== "succeeded",
          );
          if (failures.length > 0) {
            throw new Error(
              failures
                .map((entry) => {
                  if (entry.timed_out) {
                    return `${entry.name ?? entry.host_id}: timed out (op=${entry.op_id}, last_status=${entry.status})`;
                  }
                  return `${entry.name ?? entry.host_id}: status=${entry.status} error=${entry.error ?? "unknown"}`;
                })
                .join("; "),
            );
          }

          // --align-runtime-stack also rolls acp-worker.
          const reported = opts.alignRuntimeStack
            ? await Promise.all(
                waited.map(async (entry) => ({
                  ...entry,
                  ...(await acpWorkerReportAfterWait(ctx, entry.host_id)),
                })),
              )
            : waited;
          if (reported.length === 1) {
            const { host_id, op_id, status, acp_worker, acp_worker_rollout } =
              reported[0] as (typeof reported)[number] & {
                acp_worker?: unknown;
                acp_worker_rollout?: unknown;
              };
            return {
              host_id,
              op_id,
              status,
              targets,
              ...(acp_worker ? { acp_worker, acp_worker_rollout } : {}),
              ...excludedOverrideResult,
            };
          }
          return {
            status: "succeeded",
            count: reported.length,
            targets,
            hosts: reported,
            ...excludedOverrideResult,
          };
        });
      },
    );

  host
    .command("reconcile [host]")
    .description("run bootstrap/software reconcile on one or more hosts")
    .option("--all-online", "reconcile all online hosts")
    .option(
      "--force-bootstrap",
      "run the host bootstrap even when the reported lifecycle is in sync",
    )
    .option(
      "--bootstrap-scope <scope>",
      "forced bootstrap scope: full reconciles all software; helpers updates privileged helpers; environment updates managed configuration without daemon restarts",
    )
    .option("--wait", "wait for completion")
    .action(
      async (
        hostIdentifier: string | undefined,
        opts: {
          allOnline?: boolean;
          forceBootstrap?: boolean;
          bootstrapScope?: string;
          wait?: boolean;
        },
        command: Command,
      ) => {
        await withContext(command, "host reconcile", async (ctx) => {
          if (hostIdentifier && opts.allOnline) {
            throw new Error("use either <host> or --all-online, not both");
          }
          if (!hostIdentifier && !opts.allOnline) {
            throw new Error("specify <host> or use --all-online");
          }
          const bootstrapScope = parseBootstrapReconcileScope(
            opts.bootstrapScope,
          );
          if (bootstrapScope && !opts.forceBootstrap) {
            throw new Error("--bootstrap-scope requires --force-bootstrap");
          }
          // A row from the admin list, or one resolved target; the loop
          // below reads only id and name.
          const hosts: Array<HostRow | ResolvedHostTarget> = opts.allOnline
            ? (
                (await listHosts(ctx, {
                  include_deleted: false,
                  catalog: false,
                  admin_view: true,
                })) as HostRow[]
              ).filter(isHostOnlineForUpgrade)
            : [await resolveHostTarget(ctx, hostIdentifier)];

          if (hosts.length === 0) {
            return {
              status: "skipped",
              reason: "no online hosts matched",
              hosts: [],
            };
          }

          const queued = await Promise.all(
            hosts.map(async (h) => {
              const op = await ctx.hub.hosts.reconcileHostSoftware({
                id: h.id,
                force_bootstrap: opts.forceBootstrap === true,
                ...(bootstrapScope ? { bootstrap_scope: bootstrapScope } : {}),
              });
              return {
                host_id: h.id,
                name: h.name,
                op_id: op.op_id,
                status: "queued",
              };
            }),
          );

          if (!opts.wait) {
            if (queued.length === 1) {
              return {
                host_id: queued[0].host_id,
                op_id: queued[0].op_id,
                status: queued[0].status,
              };
            }
            return {
              status: "queued",
              count: queued.length,
              hosts: queued,
            };
          }

          const waited = await Promise.all(
            queued.map(async (entry) => {
              const summary = await waitForLro(ctx, entry.op_id, {
                timeoutMs: ctx.timeoutMs,
                pollMs: ctx.pollMs,
                scope: { type: "host", id: entry.host_id },
                onUpdate: createHostLroProgressReporter(ctx, entry),
              });
              return {
                ...entry,
                status: summary.status,
                timed_out: !!summary.timedOut,
                error: summary.error ?? undefined,
              };
            }),
          );

          const failures = waited.filter(
            (entry) => entry.timed_out || entry.status !== "succeeded",
          );
          if (failures.length > 0) {
            throw new Error(
              failures
                .map((entry) => {
                  if (entry.timed_out) {
                    return `${entry.name ?? entry.host_id}: timed out (op=${entry.op_id}, last_status=${entry.status})`;
                  }
                  return `${entry.name ?? entry.host_id}: status=${entry.status} error=${entry.error ?? "unknown"}`;
                })
                .join("; "),
            );
          }
          if (waited.length === 1) {
            return {
              host_id: waited[0].host_id,
              op_id: waited[0].op_id,
              status: waited[0].status,
            };
          }
          return {
            status: "succeeded",
            count: waited.length,
            hosts: waited,
          };
        });
      },
    );

  host
    .command("relocate <host>")
    .description(
      "admin: move a GCP host to another zone and/or machine type, keeping its data disk (projects see a maintenance banner)",
    )
    .option("--zone <zone>", "target zone, e.g. us-west2-a")
    .option("--machine-type <type>", "target machine type, e.g. n2-standard-32")
    .option(
      "--expected-minutes <n>",
      "maintenance window shown to users (default: estimated from the data size)",
    )
    .option("--message <text>", "extra text for the maintenance banner")
    .option(
      "--skip-backups",
      "do not back up projects before the window starts",
    )
    .option(
      "--keep-snapshot",
      "keep the final disk snapshot after a successful move",
    )
    .option("--wait", "wait for the relocation to finish")
    .option(
      "--browser-id <id>",
      "browser id for the second-factor check (default: COCALC_BROWSER_ID)",
    )
    .action(
      async (
        hostIdentifier: string,
        opts: {
          browserId?: string;
          zone?: string;
          machineType?: string;
          expectedMinutes?: string;
          message?: string;
          skipBackups?: boolean;
          keepSnapshot?: boolean;
          wait?: boolean;
        },
        command: Command,
      ) => {
        await withContext(command, "host relocate", async (ctx) => {
          if (!opts.zone && !opts.machineType) {
            throw new Error("give --zone and/or --machine-type");
          }
          const expected_minutes =
            opts.expectedMinutes != null
              ? Number(opts.expectedMinutes)
              : undefined;
          if (
            expected_minutes != null &&
            !(Number.isFinite(expected_minutes) && expected_minutes > 0)
          ) {
            throw new Error("--expected-minutes must be a positive number");
          }
          const hostRow = await resolveHostTarget(ctx, hostIdentifier);
          const browserId =
            `${opts.browserId ?? process.env.COCALC_BROWSER_ID ?? ""}`.trim();
          const op = await ctx.hub.hosts.relocateHost({
            id: hostRow.id,
            ...(browserId ? { browser_id: browserId } : undefined),
            zone: opts.zone,
            machine_type: opts.machineType,
            expected_minutes,
            message: opts.message,
            skip_backups: !!opts.skipBackups,
            keep_snapshot: !!opts.keepSnapshot,
          });
          if (!opts.wait) {
            return {
              host_id: hostRow.id,
              name: hostRow.name,
              op_id: op.op_id,
              status: "queued",
            };
          }
          const summary = await waitForLro(ctx, op.op_id, {
            // Backups and a large warm snapshot can take a while before the
            // window even starts; the operation continues if this gives up.
            timeoutMs: Math.max(ctx.timeoutMs, 2 * 60 * 60 * 1000),
            pollMs: ctx.pollMs,
            scope: { type: "host", id: hostRow.id },
            onUpdate: createHostLroProgressReporter(ctx, {
              host_id: hostRow.id,
              name: hostRow.name,
              op_id: op.op_id,
            }),
          });
          if (summary.timedOut || summary.status !== "succeeded") {
            throw new Error(
              summary.timedOut
                ? `${hostRow.name ?? hostRow.id}: relocation timed out (op=${op.op_id}, last_status=${summary.status})`
                : `${hostRow.name ?? hostRow.id}: relocation failed: ${summary.error ?? "unknown error"}`,
            );
          }
          return {
            host_id: hostRow.id,
            name: hostRow.name,
            op_id: op.op_id,
            status: summary.status,
            result: summary.result,
          };
        });
      },
    );

  host
    .command("maintenance <host>")
    .description(
      "admin: announce a scheduled maintenance window to users of a host's projects (or --clear it)",
    )
    .option("--at <time>", "start time, e.g. 2026-10-09T07:00:00Z")
    .option("--minutes <n>", "expected duration in minutes")
    .option("--message <text>", "extra text for the banner")
    .option(
      "--clear",
      "remove the announcement, or lift a relocation's fence once its operation has ended (requires a fresh second factor)",
    )
    .option(
      "--browser-id <id>",
      "browser id for the second-factor check when clearing a fence (default: COCALC_BROWSER_ID)",
    )
    .action(
      async (
        hostIdentifier: string,
        opts: {
          at?: string;
          minutes?: string;
          message?: string;
          clear?: boolean;
          browserId?: string;
        },
        command: Command,
      ) => {
        await withContext(command, "host maintenance", async (ctx) => {
          if (!opts.clear && (!opts.at || !opts.minutes)) {
            throw new Error("give --at and --minutes, or --clear");
          }
          const hostRow = await resolveHostTarget(ctx, hostIdentifier);
          const browserId =
            `${opts.browserId ?? process.env.COCALC_BROWSER_ID ?? ""}`.trim();
          const notice = await ctx.hub.hosts.setHostMaintenanceNotice({
            id: hostRow.id,
            ...(browserId ? { browser_id: browserId } : undefined),
            ...(opts.clear
              ? { clear: true }
              : {
                  scheduled_for: opts.at,
                  expected_minutes: Number(opts.minutes),
                  message: opts.message,
                }),
          });
          return {
            host_id: hostRow.id,
            name: hostRow.name,
            maintenance: notice,
          };
        });
      },
    );

  host
    .command("public-route <host> <mode>")
    .description(
      "migrate a managed host between Cloudflare Tunnel and proxied public-IP routing",
    )
    .option("--wait", "wait for migration and verification")
    .action(
      async (
        hostIdentifier: string,
        modeRaw: string,
        opts: { wait?: boolean },
        command: Command,
      ) => {
        await withContext(command, "host public-route", async (ctx) => {
          const mode = `${modeRaw ?? ""}`.trim().toLowerCase();
          if (mode !== "cloudflare-tunnel" && mode !== "cloudflare-proxy") {
            throw new Error(
              "mode must be cloudflare-tunnel or cloudflare-proxy",
            );
          }
          const hostRow = await resolveHostTarget(ctx, hostIdentifier);
          const op = await ctx.hub.hosts.setHostPublicRouteMode({
            id: hostRow.id,
            mode,
          });
          if (!opts.wait) {
            return {
              host_id: hostRow.id,
              name: hostRow.name,
              mode,
              op_id: op.op_id,
              status: "queued",
            };
          }
          const summary = await waitForLro(ctx, op.op_id, {
            timeoutMs: ctx.timeoutMs,
            pollMs: ctx.pollMs,
            scope: { type: "host", id: hostRow.id },
            onUpdate: createHostLroProgressReporter(ctx, {
              host_id: hostRow.id,
              name: hostRow.name,
              op_id: op.op_id,
            }),
          });
          if (summary.timedOut || summary.status !== "succeeded") {
            throw new Error(
              summary.timedOut
                ? `${hostRow.name ?? hostRow.id}: route migration timed out (op=${op.op_id}, last_status=${summary.status})`
                : `${hostRow.name ?? hostRow.id}: route migration failed: ${summary.error ?? "unknown error"}`,
            );
          }
          return {
            host_id: hostRow.id,
            name: hostRow.name,
            mode,
            op_id: op.op_id,
            status: summary.status,
            result: summary.result,
          };
        });
      },
    );

  host
    .command("rollout <host>")
    .description(
      "restart or drain managed host components using the software already installed on the host",
    )
    .requiredOption(
      "--component <component...>",
      "component(s): project-host, conat-router, conat-persist, acp-worker",
    )
    .option("--reason <reason>", "optional rollout reason")
    .option("--wait", "wait for completion")
    .addHelpText(
      "after",
      `
Rollout does not publish or download new software.

Use \`cocalc host upgrade\` first when you want a host to pick up a newer
project-host bundle, project bundle, or tools version. Rollout then applies
component-specific lifecycle actions against whatever bundle/config is already
current on that host.

The \`<host>\` argument accepts either the operator-assigned host name or the
\`host_id\`.

Component behavior:
- \`project-host\`: schedule a restart of the current project-host daemon.
- \`conat-router\`: restart the managed local router from the current project-host bundle.
- \`conat-persist\`: restart the managed local persist daemon from the current project-host bundle.
- \`acp-worker\`: request drain of the active ACP worker and ensure a replacement is running from the current project-host bundle. If no worker is running, spawn one. If the worker is not rolling-capable, terminate it and replace it.

${ACP_WORKER_WAIT_HELP}

Example:
  cocalc host upgrade my-project-host --artifact project-host --hub-source --wait
  cocalc host rollout my-project-host --component acp-worker --wait
  cocalc host rollout 8daeccaf-67dd-4f75-a1b1-61063710dcc9 --component acp-worker --wait
`,
    )
    .action(
      async (
        hostIdentifier: string,
        opts: {
          component?: string[];
          reason?: string;
          wait?: boolean;
        },
        command: Command,
      ) =>
        await runManagedComponentRolloutCommand(
          "host rollout",
          hostIdentifier,
          opts,
          command,
        ),
    );

  host
    .command("rollback <host>")
    .description(
      "roll back a host runtime artifact and the matching managed runtime stack",
    )
    .option(
      "--artifact <artifact>",
      "artifact to roll back (default: project-host)",
      "project-host",
    )
    .option("--to <version>", "explicit rollback version override")
    .option("--to-version <version>", "explicit rollback version override")
    .option(
      "--last-known-good",
      "use the recorded last-known-good version instead of the previous retained version",
    )
    .option(
      "--dry-run",
      "resolve the rollback version without changing desired state or queuing work",
    )
    .option("--reason <reason>", "optional rollback reason")
    .option("--no-wait", "queue rollback without waiting for completion")
    .addHelpText(
      "after",
      `
This is the high-level rollback path for the common project-host case. It
defaults to \`--artifact project-host\`, which restores the project-host artifact
and records matching desired versions for \`project-host\`, \`conat-router\`,
\`conat-persist\`, and \`acp-worker\` together.

Use \`host deploy rollback\` for the low-level single-target rollback primitive.

Examples:
  cocalc host rollback my-project-host --dry-run
  cocalc host rollback my-project-host --to previous
  cocalc host rollback my-project-host --last-known-good
`,
    )
    .action(
      async (
        hostIdentifier: string,
        opts: {
          artifact?: string;
          to?: string;
          toVersion?: string;
          lastKnownGood?: boolean;
          dryRun?: boolean;
          reason?: string;
          wait?: boolean;
        },
        command: Command,
      ) => {
        await withContext(command, "host rollback", async (ctx) => {
          const explicitVersion = `${opts.toVersion ?? opts.to ?? ""}`.trim();
          if (opts.lastKnownGood && explicitVersion) {
            throw new Error(
              "specify at most one of --to/--to-version or --last-known-good",
            );
          }
          const host = await resolveHostTarget(ctx, hostIdentifier);
          const parsedTarget = parseRuntimeDeploymentTarget({
            artifact:
              `${opts.artifact ?? "project-host"}`.trim() || "project-host",
          });
          const version =
            explicitVersion && explicitVersion !== "previous"
              ? explicitVersion
              : undefined;
          if (opts.dryRun) {
            const dryRun = await dryRunHostRuntimeDeploymentRollback({
              ctx,
              host,
              target_type: parsedTarget.target_type,
              target: parsedTarget.target,
              version,
              last_known_good: !!opts.lastKnownGood,
            });
            return {
              ...dryRun,
              affected_targets:
                parsedTarget.target === "project-host" &&
                dryRun.rollback_version
                  ? projectHostRuntimeStackTargets(dryRun.rollback_version)
                  : [
                      {
                        target_type: parsedTarget.target_type,
                        target: parsedTarget.target,
                        desired_version: dryRun.rollback_version,
                      },
                    ],
            };
          }
          const op = await ctx.hub.hosts.rollbackHostRuntimeDeployments({
            id: host.id,
            target_type: parsedTarget.target_type,
            target: parsedTarget.target,
            version,
            last_known_good: !!opts.lastKnownGood,
            reason: `${opts.reason ?? ""}`.trim() || undefined,
          });
          if (opts.wait === false) {
            return {
              host_id: host.id,
              op_id: op.op_id,
              status: "queued",
              target_type: parsedTarget.target_type,
              target: parsedTarget.target,
            };
          }
          const summary = await waitForLro(ctx, op.op_id, {
            timeoutMs: ctx.timeoutMs,
            pollMs: ctx.pollMs,
            scope: { type: "host", id: host.id },
            onUpdate: createHostLroProgressReporter(ctx, {
              host_id: host.id,
              name: host.name,
              op_id: op.op_id,
            }),
          });
          if (summary.timedOut) {
            throw new Error(
              `host rollback timed out (op=${op.op_id}, last_status=${summary.status})`,
            );
          }
          if (summary.status !== "succeeded") {
            throw new Error(
              `host rollback failed: status=${summary.status} error=${summary.error ?? "unknown"}`,
            );
          }
          const final = await ctx.hub.lro.get({ op_id: op.op_id });
          return {
            host_id: host.id,
            op_id: op.op_id,
            status: summary.status,
            rollback: final?.result ?? null,
          };
        });
      },
    );

  const deploy = host
    .command("deploy")
    .description("inspect or set desired runtime deployment state");

  deploy
    .command("restart <host>")
    .description(
      "restart one or more managed runtime components without changing desired versions",
    )
    .requiredOption(
      "--component <component...>",
      "component(s): project-host, conat-router, conat-persist, acp-worker",
    )
    .option("--reason <reason>", "optional restart reason")
    .option("--wait", "wait for completion")
    .addHelpText(
      "after",
      `
This is the restart-only deploy-surface command. It restarts the currently
desired managed components in place and does not change desired version state.

Use \`cocalc host deploy set\` or \`cocalc host deploy rollback\` when you want
to change desired versions. Use \`cocalc host deploy reconcile\` when desired
versions have already changed and you want the backend to apply any required
runtime actions.

For acp-worker, the drain and \`--wait\` behavior is the same as for
\`cocalc host rollout --component acp-worker\`; see \`cocalc host rollout --help\`.
`,
    )
    .action(
      async (
        hostIdentifier: string,
        opts: {
          component?: string[];
          reason?: string;
          wait?: boolean;
        },
        command: Command,
      ) =>
        await runManagedComponentRolloutCommand(
          "host deploy restart",
          hostIdentifier,
          { ...opts, preserveDesiredState: true },
          command,
        ),
    );

  deploy
    .command("status <host>")
    .description("show desired runtime deployment state for one host")
    .option(
      "--component <component>",
      "limit output to one or more components (repeatable or comma-separated)",
      (value, prev: string[] = []) => [...prev, value],
      [],
    )
    .option(
      "--sizes",
      "admin only: also measure installed artifact sizes on the host (slow; see below)",
    )
    .addHelpText(
      "after",
      `
Status shows two views:
- \`configured\`: host-specific overrides recorded for this host
- \`effective\`: the merged desired state after applying global defaults and host overrides
- \`observed_artifacts\`: host-local artifact inventory, current selections, and any bundle/tools versions still referenced by running projects
- \`observed_components\`: live component status reported by the host when it is online
- \`observed_host_agent\`: local rollback / last-known-good state reported by host-agent
- \`observed_targets\`: desired-vs-observed comparison for each effective runtime target
- \`acp_worker\`: acp-worker rollout state, present when the status includes acp-worker data; \`done\` is true once the desired version is running

acp-worker uses drain_then_replace, so right after an upgrade it normally
reports more than one running version (version_state \`mixed\`): the new
active worker plus older workers that exit once they have no active work. That is
the intended state. Treat \`acp_worker.done\` (desired version running) as
success; \`acp_worker.other_versions\` lists the older workers ("draining or
other", since the host does not report per-worker state). Do not wait for
acp-worker to report a single version.

Artifact sizes are omitted by default. Pass --sizes (admins only) to measure them.
Measuring walks every installed version on the host. On a host with a long version
history this can take minutes and block the host's other control calls. The walk
keeps running on the host even after this command stops waiting (30 s).
`,
    )
    .action(
      async (
        hostIdentifier: string,
        opts: { component?: string[]; sizes?: boolean },
        command: Command,
      ) => {
        const selectedComponents = opts.component?.length
          ? parseManagedComponentKindsOption(opts.component)
          : undefined;
        await withContext(command, "host deploy status", async (ctx) => {
          const host = await resolveHost(ctx, hostIdentifier);
          const status = await ctx.hub.hosts.getHostRuntimeDeploymentStatus({
            id: host.id,
            ...(opts.sizes === true ? { include_sizes: true } : {}),
          });
          const filtered = filterHostDeployStatusData(
            {
              host_id: host.id,
              name: host.name ?? undefined,
              configured: status.configured,
              effective: status.effective,
              observed_artifacts: status.observed_artifacts,
              observed_components: status.observed_components,
              observed_host_agent: status.observed_host_agent,
              observed_targets: status.observed_targets,
              rollback_targets: status.rollback_targets,
              observation_error: status.observation_error,
            },
            selectedComponents,
          );
          const acpWorker = acpWorkerVersionsFromDeployStatus(filtered);
          const data: HostDeployStatusData = acpWorker
            ? { ...filtered, acp_worker: acpWorker }
            : filtered;
          if (!ctx.globals.json && ctx.globals.output !== "json") {
            emitHostDeployStatusHuman(data, selectedComponents);
            return null;
          }
          return data;
        });
      },
    );

  deploy
    .command("history <host>")
    .description("show recent runtime deployment operations for one host")
    .option("--limit <n>", "maximum rows", "20")
    .action(
      async (
        hostIdentifier: string,
        opts: { limit?: string },
        command: Command,
      ) => {
        await withContext(command, "host deploy history", async (ctx) => {
          const host = await resolveHost(ctx, hostIdentifier);
          const limit = Math.max(
            1,
            Math.min(500, Number(opts.limit ?? "20") || 20),
          );
          const rows = summarizeHostDeployHistory(
            ((await ctx.hub.lro.list({
              scope_type: "host",
              scope_id: host.id,
              include_completed: true,
            })) ?? []) as Array<Record<string, any>>,
          ).slice(0, limit);
          if (!ctx.globals.json && ctx.globals.output !== "json") {
            if (!rows.length) {
              console.log(
                `No runtime deployment history for ${host.name ?? host.id}.`,
              );
              return null;
            }
            printArrayTable(rows);
            return null;
          }
          return {
            host_id: host.id,
            name: host.name ?? undefined,
            rows,
          };
        });
      },
    );

  deploy
    .command("reconcile [host]")
    .description(
      "apply desired runtime component state when the required artifact is already installed on the host",
    )
    .option("--all-online", "reconcile all online hosts")
    .option(
      "--component <component>",
      "limit reconcile to one or more components (repeatable or comma-separated)",
      (value, prev: string[] = []) => [...prev, value],
      [],
    )
    .option("--reason <reason>", "optional reconcile reason")
    .option("--wait", "wait for completion")
    .addHelpText(
      "after",
      `
This command only rolls out components whose desired component version already
matches the currently installed runtime artifact on the host. It does not stage
or download artifacts.

Use \`cocalc host upgrade\` or future deploy artifact staging first when the host
does not yet have the required runtime artifact version installed.
`,
    )
    .action(
      async (
        hostIdentifier: string | undefined,
        opts: {
          allOnline?: boolean;
          component?: string[];
          reason?: string;
          wait?: boolean;
        },
        command: Command,
      ) => {
        await withContext(command, "host deploy reconcile", async (ctx) => {
          if (hostIdentifier && opts.allOnline) {
            throw new Error("use either <host> or --all-online, not both");
          }
          if (!hostIdentifier && !opts.allOnline) {
            throw new Error("specify <host> or use --all-online");
          }
          const components = opts.component?.length
            ? parseManagedComponentKindsOption(opts.component)
            : undefined;
          // A row from the admin list, or one resolved target; the loop
          // below reads only id and name.
          const hosts: Array<HostRow | ResolvedHostTarget> = opts.allOnline
            ? (
                (await listHosts(ctx, {
                  include_deleted: false,
                  catalog: false,
                  admin_view: true,
                })) as HostRow[]
              ).filter(isHostOnlineForUpgrade)
            : [await resolveHostTarget(ctx, hostIdentifier)];
          if (hosts.length === 0) {
            return {
              status: "skipped",
              reason: "no online hosts matched",
              requested_components: components ?? [],
              hosts: [],
            };
          }
          const queued = await Promise.all(
            hosts.map(async (host) => {
              const op = await ctx.hub.hosts.reconcileHostRuntimeDeployments({
                id: host.id,
                components,
                reason: `${opts.reason ?? ""}`.trim() || undefined,
              });
              return {
                host_id: host.id,
                name: host.name,
                op_id: op.op_id,
                status: "queued",
              };
            }),
          );
          if (!opts.wait) {
            if (queued.length === 1) {
              return {
                host_id: queued[0].host_id,
                op_id: queued[0].op_id,
                status: queued[0].status,
                requested_components: components ?? [],
              };
            }
            return {
              status: "queued",
              count: queued.length,
              requested_components: components ?? [],
              hosts: queued,
            };
          }
          const waited = await Promise.all(
            queued.map(async (entry) => {
              const summary = await waitForLro(ctx, entry.op_id, {
                timeoutMs: ctx.timeoutMs,
                pollMs: ctx.pollMs,
                scope: { type: "host", id: entry.host_id },
                onUpdate: createHostLroProgressReporter(ctx, entry),
              });
              return {
                ...entry,
                status: summary.status,
                timed_out: !!summary.timedOut,
                error: summary.error ?? undefined,
                result:
                  summary.result && typeof summary.result === "object"
                    ? summary.result
                    : undefined,
              };
            }),
          );
          const failures = waited.filter(
            (entry) => entry.timed_out || entry.status !== "succeeded",
          );
          if (failures.length > 0) {
            throw new Error(
              failures
                .map((entry) => {
                  if (entry.timed_out) {
                    return `${entry.name ?? entry.host_id}: timed out (op=${entry.op_id}, last_status=${entry.status})`;
                  }
                  return `${entry.name ?? entry.host_id}: status=${entry.status} error=${entry.error ?? "unknown"}`;
                })
                .join("; "),
            );
          }
          if (waited.length === 1) {
            return {
              host_id: waited[0].host_id,
              op_id: waited[0].op_id,
              status: waited[0].status,
              requested_components: components ?? [],
              ...(waited[0].result ?? {}),
            };
          }
          return {
            status: "succeeded",
            count: waited.length,
            requested_components: components ?? [],
            hosts: waited,
          };
        });
      },
    );

  deploy
    .command("rollback <host>")
    .description(
      "roll back one desired runtime target to an explicit, previous, or last-known-good version",
    )
    .option(
      "--component <component>",
      "component: project-host, conat-router, conat-persist, acp-worker",
    )
    .option(
      "--artifact <artifact>",
      "artifact: project-host, container-runtime, project-bundle, tools, bootstrap-environment",
    )
    .option("--to-version <version>", "explicit rollback version override")
    .option(
      "--last-known-good",
      "use the recorded last-known-good version instead of the previous retained version",
    )
    .option(
      "--dry-run",
      "resolve the rollback version without changing desired state or queuing work",
    )
    .option("--reason <reason>", "optional rollback reason")
    .option("--wait", "wait for completion")
    .addHelpText(
      "after",
      `
Rollback records the chosen desired version first, then reuses the existing
host upgrade and managed rollout/reconcile primitives.

By default rollback chooses the previous retained version from
\`host deploy status\`. Use \`--last-known-good\` to prefer the stored recovery
version when available, or \`--to-version\` to force a specific published version.
`,
    )
    .action(
      async (
        hostIdentifier: string,
        opts: {
          component?: string;
          artifact?: string;
          toVersion?: string;
          lastKnownGood?: boolean;
          dryRun?: boolean;
          reason?: string;
          wait?: boolean;
        },
        command: Command,
      ) => {
        await withContext(command, "host deploy rollback", async (ctx) => {
          if (opts.lastKnownGood && `${opts.toVersion ?? ""}`.trim()) {
            throw new Error(
              "specify at most one of --to-version or --last-known-good",
            );
          }
          const host = await resolveHostTarget(ctx, hostIdentifier);
          const parsedTarget = parseRuntimeDeploymentTarget(opts);
          if (opts.dryRun) {
            return await dryRunHostRuntimeDeploymentRollback({
              ctx,
              host,
              target_type: parsedTarget.target_type,
              target: parsedTarget.target,
              version: `${opts.toVersion ?? ""}`.trim() || undefined,
              last_known_good: !!opts.lastKnownGood,
            });
          }
          const op = await ctx.hub.hosts.rollbackHostRuntimeDeployments({
            id: host.id,
            target_type: parsedTarget.target_type,
            target: parsedTarget.target,
            version: `${opts.toVersion ?? ""}`.trim() || undefined,
            last_known_good: !!opts.lastKnownGood,
            reason: `${opts.reason ?? ""}`.trim() || undefined,
          });
          if (!opts.wait) {
            return {
              host_id: host.id,
              op_id: op.op_id,
              status: "queued",
              target_type: parsedTarget.target_type,
              target: parsedTarget.target,
            };
          }
          const summary = await waitForLro(ctx, op.op_id, {
            timeoutMs: ctx.timeoutMs,
            pollMs: ctx.pollMs,
            scope: { type: "host", id: host.id },
            onUpdate: createHostLroProgressReporter(ctx, {
              host_id: host.id,
              name: host.name,
              op_id: op.op_id,
            }),
          });
          if (summary.timedOut) {
            throw new Error(
              `host deploy rollback timed out (op=${op.op_id}, last_status=${summary.status})`,
            );
          }
          if (summary.status !== "succeeded") {
            throw new Error(
              `host deploy rollback failed: status=${summary.status} error=${summary.error ?? "unknown"}`,
            );
          }
          const final = await ctx.hub.lro.get({ op_id: op.op_id });
          return {
            host_id: host.id,
            op_id: op.op_id,
            status: summary.status,
            rollback: final?.result ?? null,
          };
        });
      },
    );

  deploy
    .command("resume-default [host]")
    .description(
      "remove host-scoped deployment override(s) so hosts follow the global default again",
    )
    .option(
      "--all-hosts",
      "apply to every non-deleted host visible in the admin host list",
    )
    .option(
      "--component <component>",
      "component: project-host, conat-router, conat-persist, acp-worker",
    )
    .option(
      "--artifact <artifact>",
      "artifact: project-host, container-runtime, project-bundle, tools, bootstrap-environment",
    )
    .option(
      "--runtime-stack",
      "with --artifact project-host, also remove managed component overrides",
    )
    .addHelpText(
      "after",
      `
This removes the selected host-scoped desired-state record and replaces the
host scope with the remaining records unchanged. After that, the effective
desired state for the selected target falls back to the global default.

Use \`--artifact project-host --runtime-stack\` to deliberately remove the
project-host, conat-router, conat-persist, and acp-worker component overrides
at the same time. Without \`--runtime-stack\`, only the selected artifact or
component record is removed.

With \`--all-hosts\`, this applies to every non-deleted host visible in the
admin host list, including user-created dedicated hosts.

If the host is running, the backend may immediately queue the corresponding
automatic reconcile or artifact upgrade work.
`,
    )
    .action(
      async (
        hostIdentifier: string | undefined,
        opts: {
          allHosts?: boolean;
          component?: string;
          artifact?: string;
          runtimeStack?: boolean;
        },
        command: Command,
      ) => {
        await withContext(
          command,
          "host deploy resume-default",
          async (ctx) => {
            const parsedTarget = parseRuntimeDeploymentTarget(opts);
            if (
              opts.runtimeStack &&
              !(
                parsedTarget.target_type === "artifact" &&
                parsedTarget.target === "project-host"
              )
            ) {
              throw new Error(
                "--runtime-stack requires --artifact project-host",
              );
            }
            if (
              !ctx.hub.hosts.listHostRuntimeDeployments ||
              !ctx.hub.hosts.setHostRuntimeDeployments
            ) {
              throw new Error(
                "hub does not support listing or setting runtime deployments",
              );
            }
            if (opts.allHosts) {
              if (`${hostIdentifier ?? ""}`.trim()) {
                throw new Error("do not specify a host when using --all-hosts");
              }
              const hosts = await listHosts(ctx, {
                include_deleted: false,
                admin_view: true,
              });
              const results: any[] = [];
              for (const host of hosts) {
                results.push(
                  await resumeHostRuntimeDeploymentDefault({
                    ctx,
                    host,
                    parsedTarget,
                    runtimeStack: !!opts.runtimeStack,
                  }),
                );
              }
              return {
                target_type: parsedTarget.target_type,
                target: parsedTarget.target,
                host_count: results.length,
                removed_count: results.filter((result) => result.removed)
                  .length,
                results,
              };
            }
            if (!`${hostIdentifier ?? ""}`.trim()) {
              throw new Error("specify a host or pass --all-hosts");
            }
            const host = await resolveHost(ctx, hostIdentifier);
            return await resumeHostRuntimeDeploymentDefault({
              ctx,
              host,
              parsedTarget,
              runtimeStack: !!opts.runtimeStack,
            });
          },
        );
      },
    );

  deploy
    .command("rollout-fleet")
    .description(
      "roll out host runtime components to an online bay cohort using a canary and bounded waves",
    )
    .requiredOption("--desired-version <version>", "project-host version")
    .option(
      "--component <component>",
      "managed component (repeatable or comma-separated; default: project-host)",
      (value, prev: string[] = []) => [...prev, value],
      [],
    )
    .option("--all-online", "target every currently online host")
    .option("--canary <host>", "canary host name or host_id")
    .option(
      "--max-concurrent <count>",
      "maximum hosts in each post-canary wave",
      "2",
    )
    .option(
      "--canary-stabilize-seconds <seconds>",
      "continuous healthy time required after the canary",
      "180",
    )
    .option(
      "--stabilize-seconds <seconds>",
      "continuous healthy time required after each later wave",
      "60",
    )
    .option("--base-url <url>", "software base URL")
    .option("--reason <reason>", "rollout reason")
    .option(
      "--no-promote-global",
      "leave the successful hosts as explicit exceptions instead of updating the bay default",
    )
    .option(
      "--latency-gate <mode>",
      "enforce: stop when browser latency gets worse; advisory: only record it",
      "enforce",
    )
    .option("--wait", "wait for the durable campaign to finish")
    .addHelpText(
      "after",
      `
The campaign is durable and runs on the authoritative bay. It upgrades one
canary first, requires a continuous healthy stabilization interval, and then
continues in bounded waves. Any failed host or automatic rollback pauses the
campaign before another wave starts.

After each wave a health gate compares the site with the campaign's baseline.
Browser latency counts only for metrics with at least 50 samples in the last
hour. With --latency-gate advisory a latency regression is recorded but does
not stop the campaign (for low-traffic windows); recovery, backup, telemetry
and failed-host gates always stop it.

A host counts as converged for acp-worker once the desired worker version is
running. Older acp-workers that are still draining their active work do not
hold a wave back and do not fail the campaign.

The initial implementation is deliberately bay-local. A mixed-bay cohort is
rejected instead of routing a fleet mutation through a non-authoritative bay.
`,
    )
    .action(
      async (
        opts: {
          desiredVersion?: string;
          component?: string[];
          allOnline?: boolean;
          canary?: string;
          maxConcurrent?: string;
          canaryStabilizeSeconds?: string;
          stabilizeSeconds?: string;
          baseUrl?: string;
          reason?: string;
          promoteGlobal?: boolean;
          latencyGate?: string;
          wait?: boolean;
        },
        command: Command,
      ) => {
        await withContext(command, "host deploy rollout-fleet", async (ctx) => {
          if (!opts.allOnline) {
            throw new Error("host deploy rollout-fleet requires --all-online");
          }
          const latencyGate = parseFleetLatencyGateOption(opts.latencyGate);
          const parseInteger = ({
            value,
            name,
            min,
            max,
          }: {
            value: string | undefined;
            name: string;
            min: number;
            max: number;
          }) => {
            const parsed = Number(value);
            if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
              throw new Error(
                `${name} must be an integer from ${min} through ${max}`,
              );
            }
            return parsed;
          };
          const components = opts.component?.length
            ? parseManagedComponentKindsOption(opts.component)
            : (["project-host"] as const);
          const allHosts = (
            (await listHosts(ctx, {
              include_deleted: false,
              catalog: false,
              admin_view: true,
            })) as HostRow[]
          ).filter(isHostOnlineForUpgrade);
          const pinnedHosts = allHosts.filter((host) => {
            const targets =
              host.runtime_exception_summary?.host_override_targets ?? [];
            return components.some((component) => targets.includes(component));
          });
          const hosts = allHosts.filter(
            (host) => !pinnedHosts.some((pinned) => pinned.id === host.id),
          );
          if (!hosts.length) {
            return {
              status: "skipped",
              reason: pinnedHosts.length
                ? "all online hosts are pinned for the selected components"
                : "no online hosts matched",
              hosts: [],
              excluded_pinned_hosts: pinnedHosts.map((host) => ({
                host_id: host.id,
                name: host.name,
              })),
            };
          }
          const bayIds = new Set(
            hosts.map((host) => `${host.bay_id ?? ""}`.trim()).filter(Boolean),
          );
          if (bayIds.size > 1) {
            throw new Error(
              `host deploy rollout-fleet requires one authoritative bay; matched bays: ${Array.from(bayIds).join(", ")}`,
            );
          }
          const projectCount = (host: HostRow) => {
            const sampled = Number(
              host?.metrics?.current?.running_project_count ??
                host?.metrics?.current?.assigned_project_count,
            );
            if (Number.isFinite(sampled)) return sampled;
            const projects = (host as any).projects;
            if (Array.isArray(projects)) return projects.length;
            const count = Number(projects ?? 0);
            return Number.isFinite(count) ? count : 0;
          };
          const ordered = [...hosts].sort(
            (left, right) =>
              projectCount(left) - projectCount(right) ||
              `${left.name ?? left.id}`.localeCompare(
                `${right.name ?? right.id}`,
              ),
          );
          let canary = ordered[0];
          if (`${opts.canary ?? ""}`.trim()) {
            const resolved = await resolveHost(ctx, opts.canary!);
            canary =
              hosts.find((host) => host.id === resolved.id) ??
              (() => {
                throw new Error(
                  "canary host is not in the online rollout cohort",
                );
              })();
          }
          const rollout = await ctx.hub.hosts.rolloutHostRuntimeFleet({
            host_ids: [
              canary.id,
              ...ordered
                .filter((host) => host.id !== canary.id)
                .map((host) => host.id),
            ],
            artifact: "project-host",
            version: `${opts.desiredVersion ?? ""}`.trim(),
            components: [...components],
            base_url: `${opts.baseUrl ?? ""}`.trim() || undefined,
            canary_host_id: canary.id,
            max_concurrent: parseInteger({
              value: opts.maxConcurrent,
              name: "--max-concurrent",
              min: 1,
              max: 5,
            }),
            canary_stabilize_seconds: parseInteger({
              value: opts.canaryStabilizeSeconds,
              name: "--canary-stabilize-seconds",
              min: 0,
              max: 1800,
            }),
            stabilize_seconds: parseInteger({
              value: opts.stabilizeSeconds,
              name: "--stabilize-seconds",
              min: 0,
              max: 600,
            }),
            promote_global: opts.promoteGlobal !== false,
            reason: `${opts.reason ?? ""}`.trim() || undefined,
            latency_gate: latencyGate,
          });
          if (!opts.wait) {
            return {
              status: "queued",
              ...rollout,
              canary_host_id: canary.id,
              excluded_pinned_hosts: pinnedHosts.map((host) => ({
                host_id: host.id,
                name: host.name,
              })),
            };
          }
          const summary = await waitForLro(ctx, rollout.op_id, {
            // The default command timeout is often shorter than the deliberate
            // canary and wave observation windows.
            timeoutMs: Math.max(ctx.timeoutMs, 60 * 60_000),
            pollMs: ctx.pollMs,
            onUpdate: createHostLroProgressReporter(ctx, {
              host_id: rollout.scope_id,
              name: "runtime fleet rollout",
              op_id: rollout.op_id,
            }),
          });
          if (summary.timedOut) {
            throw new Error(
              `runtime fleet rollout timed out (op=${rollout.op_id}, last_status=${summary.status})`,
            );
          }
          if (summary.status !== "succeeded") {
            throw new Error(
              `runtime fleet rollout ${summary.status}: ${summary.error ?? "unknown error"}`,
            );
          }
          return {
            status: summary.status,
            op_id: rollout.op_id,
            canary_host_id: canary.id,
            excluded_pinned_hosts: pinnedHosts.map((host) => ({
              host_id: host.id,
              name: host.name,
            })),
            result: summary.result,
          };
        });
      },
    );

  deploy
    .command("set")
    .description(
      "upsert desired runtime deployment state for one host or for the global default scope",
    )
    .requiredOption("--desired-version <version>", "desired version")
    .option("--host <host>", "target one host by name or host_id")
    .option("--global", "target the global default scope (admin only)")
    .option(
      "--component <component>",
      "component: project-host, conat-router, conat-persist, acp-worker",
    )
    .option(
      "--artifact <artifact>",
      "artifact: project-host, container-runtime, project-bundle, tools, bootstrap-environment",
    )
    .option("--policy <policy>", "restart_now or drain_then_replace")
    .option(
      "--drain-deadline-seconds <seconds>",
      "optional drain deadline in seconds",
    )
    .option("--reason <reason>", "optional rollout reason")
    .option(
      "--replace",
      "replace the entire selected scope instead of upserting",
    )
    .option(
      "--align-runtime-stack",
      "when setting --artifact project-host, also set all host-managed components to that version",
    )
    .addHelpText(
      "after",
      `
This command records desired state. It does not itself publish software or
restart anything. Existing \`host upgrade\` and \`host rollout\` remain the
low-level imperative path while the desired-state flow is being built out.

Global artifact targets also define the promoted defaults for newly provisioned
hosts. A host created after:

  cocalc host deploy set --global --artifact project-host --desired-version X

will bootstrap with project-host artifact version \`X\`, even if a newer build
has already been published to the software bucket.

Setting a project-host artifact does not automatically restart every managed
host service. Use \`--align-runtime-stack\` only when project-host,
conat-router, conat-persist, and acp-worker should all move to the same
project-host artifact version.

acp-worker follows drain_then_replace: once the new acp-worker version is
running, older workers keep running until they have no active work left.
The host then reports more than one acp-worker version; that is expected and
does not mean the desired state was not applied. Check \`acp_worker.done\`
from \`cocalc host deploy status\` to see whether the new version is running.

Use \`--desired-version\`, not \`--version\`. The CLI reserves \`--version\`
globally for printing the CLI version.

Examples:
  cocalc host deploy set --host my-project-host --component acp-worker --desired-version 20260415T061257Z-c97e9c71486d
  cocalc host deploy set --global --artifact project-bundle --desired-version 20260415T061257Z-c97e9c71486d
`,
    )
    .action(
      async (
        opts: {
          host?: string;
          global?: boolean;
          component?: string;
          artifact?: string;
          desiredVersion?: string;
          policy?: string;
          drainDeadlineSeconds?: string;
          reason?: string;
          replace?: boolean;
          alignRuntimeStack?: boolean;
        },
        command: Command,
      ) => {
        await withContext(command, "host deploy set", async (ctx) => {
          const scope_type = opts.global ? "global" : "host";
          if (!!opts.global === !!opts.host) {
            throw new Error("specify exactly one of --host or --global");
          }
          const target = parseRuntimeDeploymentTarget(opts);
          if (
            opts.alignRuntimeStack &&
            (target.target_type !== "artifact" ||
              target.target !== "project-host")
          ) {
            throw new Error(
              "--align-runtime-stack can only be used with --artifact project-host",
            );
          }
          const policy = parseRuntimeDeploymentPolicy(opts.policy);
          const drain_deadline_seconds =
            opts.drainDeadlineSeconds == null
              ? undefined
              : parseOptionalPositiveInteger(
                  opts.drainDeadlineSeconds,
                  "--drain-deadline-seconds",
                );
          const resolvedHost = opts.host
            ? await resolveHostTarget(ctx, opts.host)
            : undefined;
          const deployments = await ctx.hub.hosts.setHostRuntimeDeployments({
            scope_type,
            id: resolvedHost?.id,
            deployments: [
              {
                ...target,
                desired_version: `${opts.desiredVersion ?? ""}`.trim(),
                rollout_policy: policy,
                drain_deadline_seconds,
                rollout_reason: `${opts.reason ?? ""}`.trim() || undefined,
              },
            ],
            replace: !!opts.replace,
            align_runtime_stack: opts.alignRuntimeStack ? true : undefined,
          });
          return {
            scope_type,
            host_id: resolvedHost?.id,
            host_name: resolvedHost?.name,
            deployments,
          };
        });
      },
    );

  host
    .command("ssh <host>")
    .description("ssh into host (owner-only key install supported)")
    .option(
      "--network <network>",
      "private|public|auto (default: profile setting, otherwise auto)",
    )
    .option(
      "--user <user>",
      "ssh username (defaults to host ssh_user or ubuntu)",
    )
    .option("--port <port>", "override ssh port")
    .option("--identity <path>", "ssh private key path")
    .option(
      "--install-key",
      "install local public key into host authorized_keys",
    )
    .option(
      "--key-path <path>",
      "ssh key base path (default: ~/.ssh/id_ed25519)",
    )
    .option("--print", "print ssh command without connecting")
    .option("--no-connect", "do not open ssh session")
    .action(
      async (
        hostIdentifier: string,
        opts: {
          network?: string;
          user?: string;
          port?: string;
          identity?: string;
          installKey?: boolean;
          keyPath?: string;
          print?: boolean;
          connect?: boolean;
        },
        command: Command,
      ) => {
        await withContext(command, "host ssh", async (ctx) => {
          const endpoint = await resolveHostSshEndpoint(
            ctx,
            hostIdentifier,
            opts.network ?? ctx.globals.hostSshNetwork ?? "auto",
          );
          let installResult:
            | (HostSshAuthorizedKeysRow & { added: boolean })
            | null = null;
          let keyInfo: any = null;
          if (opts.installKey) {
            keyInfo = await ensureSyncKeyPair(opts.keyPath);
            installResult = (await ctx.hub.hosts.addHostSshAuthorizedKey({
              id: endpoint.host.id,
              public_key: keyInfo.public_key,
              user:
                `${opts.user ?? endpoint.ssh_user ?? "ubuntu"}`.trim() ||
                "ubuntu",
            })) as HostSshAuthorizedKeysRow & { added: boolean };
          }

          const user =
            `${opts.user ?? endpoint.ssh_user ?? "ubuntu"}`.trim() || "ubuntu";
          const parsedPort = opts.port == null ? undefined : Number(opts.port);
          if (
            parsedPort != null &&
            (!Number.isInteger(parsedPort) ||
              parsedPort <= 0 ||
              parsedPort > 65535)
          ) {
            throw new Error("--port must be an integer between 1 and 65535");
          }
          const port = parsedPort ?? endpoint.ssh_port ?? undefined;
          const sshTarget = `${user}@${endpoint.ssh_host}`;
          const sshArgs: string[] = [];
          if (port != null) {
            sshArgs.push("-p", String(port));
          }
          if (opts.identity) {
            sshArgs.push("-i", expandUserPath(opts.identity));
          }
          sshArgs.push(sshTarget);
          const sshCommand = `ssh ${sshArgs.map((arg) => JSON.stringify(arg)).join(" ")}`;

          if (ctx.globals.json || ctx.globals.output === "json") {
            if (opts.print === false && opts.connect !== false) {
              throw new Error(
                "interactive ssh is not supported with --json; use --print or --no-connect",
              );
            }
            return {
              host_id: endpoint.host.id,
              host_name: endpoint.host.name,
              ssh_server: endpoint.ssh_server,
              network: endpoint.network,
              requested_network: endpoint.requested_network,
              resolved_ip: endpoint.resolved_ip,
              selection_reason: endpoint.selection_reason,
              ssh_host: endpoint.ssh_host,
              ssh_port: port ?? null,
              ssh_target: sshTarget,
              command: sshCommand,
              key_installed: installResult?.added ?? false,
              key_path: keyInfo?.public_key_path ?? null,
            };
          }

          if (opts.print || opts.connect === false) {
            return {
              host_id: endpoint.host.id,
              host_name: endpoint.host.name,
              ssh_server: endpoint.ssh_server,
              network: endpoint.network,
              requested_network: endpoint.requested_network,
              resolved_ip: endpoint.resolved_ip,
              selection_reason: endpoint.selection_reason,
              ssh_host: endpoint.ssh_host,
              ssh_port: port ?? null,
              ssh_target: sshTarget,
              command: sshCommand,
              key_installed: installResult?.added ?? false,
              key_path: keyInfo?.public_key_path ?? null,
            };
          }

          const result = spawnSync("ssh", sshArgs, { stdio: "inherit" });
          if (result.error) {
            throw new Error(`failed to run ssh: ${result.error.message}`);
          }
          const status = result.status ?? 0;
          if (status !== 0) {
            throw new Error(`ssh exited with code ${status}`);
          }
          return {
            host_id: endpoint.host.id,
            host_name: endpoint.host.name,
            ssh_target: sshTarget,
            key_installed: installResult?.added ?? false,
            key_path: keyInfo?.public_key_path ?? null,
            status: "connected",
          };
        });
      },
    );

  host
    .command("create <name>")
    .description("create a cloud host record (non-self provider)")
    .requiredOption("--provider <provider>", "provider id, e.g. gcp")
    .option(
      "--region <region>",
      "provider region (inferred from --zone when possible)",
    )
    .option("--size <size>", "size label (defaults to --machine-type when set)")
    .option("--gpu", "mark host as gpu-enabled")
    .option("--pricing-model <model>", "on_demand|spot", "on_demand")
    .option("--interruption-restore-policy <policy>", "none|immediate")
    .option("--machine-type <machineType>", "provider machine type")
    .option("--zone <zone>", "provider zone")
    .option("--disk-gb <diskGb>", "boot disk size in GB")
    .option("--disk-type <diskType>", "disk type: ssd|balanced|ssd_io_m3")
    .option("--shared-disk-gb <diskGb>", "shared /scratch disk size in GB")
    .option(
      "--shared-disk-type <diskType>",
      "shared /scratch disk type: ssd|balanced|ssd_io_m3",
    )
    .option(
      "--storage-mode <storageMode>",
      "storage mode: persistent|ephemeral",
      "persistent",
    )
    .option(
      "--funding-mode <fundingMode>",
      "account-prepaid|account-postpaid|site-funded",
    )
    .option("--machine-json <json>", "additional machine JSON object")
    .option("--wait", "wait for host to become running")
    .action(
      async (
        name: string,
        opts: {
          provider: string;
          region?: string;
          size?: string;
          gpu?: boolean;
          pricingModel?: string;
          interruptionRestorePolicy?: string;
          machineType?: string;
          zone?: string;
          diskGb?: string;
          diskType?: string;
          sharedDiskGb?: string;
          sharedDiskType?: string;
          storageMode?: string;
          fundingMode?: string;
          machineJson?: string;
          wait?: boolean;
        },
        command: Command,
      ) => {
        await withContext(command, "host create", async (ctx) => {
          const provider = normalizeHostProviderValue(opts.provider);
          if (provider === "self-host") {
            throw new Error(
              "non-self host create does not support provider 'self-host'; use host create-self",
            );
          }

          const machine = parseHostMachineJson(opts.machineJson);
          machine.cloud = provider;

          const machineType = `${opts.machineType ?? ""}`.trim();
          if (machineType) {
            machine.machine_type = machineType;
          }
          const zone = `${opts.zone ?? ""}`.trim();
          if (zone) {
            machine.zone = zone;
          }

          const diskGb = parseOptionalPositiveInteger(opts.diskGb, "--disk-gb");
          if (diskGb != null) {
            machine.disk_gb = diskGb;
          }

          const diskTypeRaw = `${opts.diskType ?? ""}`.trim().toLowerCase();
          if (diskTypeRaw) {
            if (!HOST_CREATE_DISK_TYPES.has(diskTypeRaw)) {
              throw new Error(
                `--disk-type must be one of: ${Array.from(HOST_CREATE_DISK_TYPES).join(", ")}`,
              );
            }
            machine.disk_type = diskTypeRaw as HostMachine["disk_type"];
          }

          const sharedDiskGb = parseOptionalPositiveInteger(
            opts.sharedDiskGb,
            "--shared-disk-gb",
          );
          if (sharedDiskGb != null) {
            machine.shared_disk_gb = sharedDiskGb;
          }
          const sharedDiskTypeRaw = `${opts.sharedDiskType ?? ""}`
            .trim()
            .toLowerCase();
          if (sharedDiskTypeRaw) {
            if (!HOST_SHARED_SCRATCH_DISK_TYPES.has(sharedDiskTypeRaw)) {
              throw new Error(
                `--shared-disk-type must be one of: ${Array.from(HOST_SHARED_SCRATCH_DISK_TYPES).join(", ")}`,
              );
            }
            machine.shared_disk_type =
              sharedDiskTypeRaw as HostMachine["shared_disk_type"];
          }

          const storageModeRaw = `${opts.storageMode ?? ""}`
            .trim()
            .toLowerCase();
          if (storageModeRaw) {
            if (!HOST_CREATE_STORAGE_MODES.has(storageModeRaw)) {
              throw new Error(
                `--storage-mode must be one of: ${Array.from(HOST_CREATE_STORAGE_MODES).join(", ")}`,
              );
            }
            machine.storage_mode =
              storageModeRaw as HostMachine["storage_mode"];
          }
          const fundingModeRaw = `${opts.fundingMode ?? ""}`
            .trim()
            .toLowerCase();
          if (
            fundingModeRaw &&
            !HOST_CREATE_FUNDING_MODES.has(fundingModeRaw)
          ) {
            throw new Error(
              `--funding-mode must be one of: ${Array.from(HOST_CREATE_FUNDING_MODES).join(", ")}`,
            );
          }

          const region =
            `${opts.region ?? ""}`.trim() || inferRegionFromZone(machine.zone);
          if (!region) {
            throw new Error(
              "--region is required (or provide a zonal --zone like 'us-west1-a' to infer region)",
            );
          }

          const size =
            `${opts.size ?? ""}`.trim() ||
            `${machine.machine_type ?? ""}`.trim();
          if (!size) {
            throw new Error("--size is required (or provide --machine-type)");
          }

          const gpu = !!opts.gpu || Number(machine.gpu_count ?? 0) > 0;
          const created = (await ctx.hub.hosts.createHost({
            name,
            region,
            size,
            gpu,
            funding_mode: fundingModeRaw || undefined,
            pricing_model: opts.pricingModel as any,
            interruption_restore_policy:
              (opts.interruptionRestorePolicy as any) ?? undefined,
            machine,
          })) as HostRow;

          if (!opts.wait) {
            return {
              host_id: created.id,
              name: created.name,
              provider,
              region: created.region ?? region,
              pricing_model: created.pricing_model ?? "on_demand",
              interruption_restore_policy:
                created.interruption_restore_policy ?? null,
              size: created.size ?? size,
              status: created.status ?? "",
              gpu: !!created.gpu,
            };
          }

          const progressReporter = createHostProgressReporter(ctx);
          const waited = await waitForHostCreateReady(ctx, created.id, {
            timeoutMs: ctx.timeoutMs,
            pollMs: ctx.pollMs,
            onProgress: progressReporter,
          });
          if (waited.timedOut) {
            throw new Error(
              `host create timed out after ${ctx.timeoutMs}ms (host_id=${created.id}, last_status=${waited.host.status ?? "unknown"}${formatBootstrapTimeoutDetail(waited.host)})`,
            );
          }

          return {
            host_id: waited.host.id,
            name: waited.host.name,
            provider,
            region: waited.host.region ?? region,
            pricing_model: waited.host.pricing_model ?? "on_demand",
            interruption_restore_policy:
              waited.host.interruption_restore_policy ?? null,
            size: waited.host.size ?? size,
            status: waited.host.status ?? "",
            gpu: !!waited.host.gpu,
            waited: true,
          };
        });
      },
    );

  host
    .command("create-self <name>")
    .description("create a self-host host record")
    .requiredOption("--ssh-target <target>", "ssh target, e.g. ubuntu@10.0.0.2")
    .option("--region <region>", "region label", "pending")
    .option("--size <size>", "size label", "custom")
    .option("--cpu <count>", "cpu count", "2")
    .option("--ram-gb <gb>", "ram in GB", "8")
    .option("--disk-gb <gb>", "disk in GB", "40")
    .option("--gpu", "mark host as having gpu")
    .option("--pricing-model <model>", "on_demand|spot", "on_demand")
    .option("--interruption-restore-policy <policy>", "none|immediate")
    .action(
      async (
        name: string,
        opts: {
          sshTarget: string;
          region?: string;
          size?: string;
          cpu?: string;
          ramGb?: string;
          diskGb?: string;
          gpu?: boolean;
          pricingModel?: string;
          interruptionRestorePolicy?: string;
        },
        command: Command,
      ) => {
        await withContext(command, "host create-self", async (ctx) => {
          const cpu = Math.max(1, Number(opts.cpu ?? "2") || 2);
          const ram_gb = Math.max(1, Number(opts.ramGb ?? "8") || 8);
          const disk_gb = Math.max(10, Number(opts.diskGb ?? "40") || 40);
          const host = (await ctx.hub.hosts.createHost({
            name,
            region: opts.region ?? "pending",
            size: opts.size ?? "custom",
            gpu: !!opts.gpu,
            pricing_model: opts.pricingModel as any,
            interruption_restore_policy:
              (opts.interruptionRestorePolicy as any) ?? undefined,
            machine: {
              cloud: "self-host",
              storage_mode: "persistent",
              disk_gb,
              metadata: {
                cpu,
                ram_gb,
                self_host_mode: "local",
                self_host_kind: "direct",
                self_host_ssh_target: opts.sshTarget,
              },
            },
          })) as HostRow;
          return {
            host_id: host.id,
            name: host.name,
            status: host.status ?? "",
            region: host.region ?? "",
            pricing_model: host.pricing_model ?? "on_demand",
            interruption_restore_policy:
              host.interruption_restore_policy ?? null,
            size: host.size ?? "",
            gpu: !!host.gpu,
          };
        });
      },
    );

  host
    .command("start <host>")
    .description("start a host")
    .option("--wait", "wait for completion")
    .action(
      async (
        hostIdentifier: string,
        opts: { wait?: boolean },
        command: Command,
      ) => {
        await withContext(command, "host start", async (ctx) => {
          const h = await resolveHostTarget(ctx, hostIdentifier);
          const op = await ctx.hub.hosts.startHost({ id: h.id });
          if (!opts.wait) {
            return {
              host_id: h.id,
              op_id: op.op_id,
              status: "queued",
            };
          }
          const waitStarted = Date.now();
          const summary = await waitForLro(ctx, op.op_id, {
            timeoutMs: ctx.timeoutMs,
            pollMs: ctx.pollMs,
            scope: { type: "host", id: h.id },
            onUpdate: createHostLroProgressReporter(ctx, {
              host_id: h.id,
              name: h.name,
              op_id: op.op_id,
            }),
          });
          if (summary.timedOut) {
            throw new Error(
              `host start timed out (op=${op.op_id}, last_status=${summary.status})`,
            );
          }
          if (summary.status !== "succeeded") {
            throw new Error(
              `host start failed: status=${summary.status} error=${summary.error ?? "unknown"}`,
            );
          }
          const progressReporter = createHostProgressReporter(ctx);
          const waited = await waitForHostCreateReady(ctx, h.id, {
            timeoutMs: Math.max(
              ctx.pollMs,
              ctx.timeoutMs - (Date.now() - waitStarted),
            ),
            pollMs: ctx.pollMs,
            onProgress: progressReporter,
          });
          if (waited.timedOut) {
            throw new Error(
              `host start timed out after ${ctx.timeoutMs}ms (op=${op.op_id}, last_status=${waited.host.status ?? "unknown"}${formatBootstrapTimeoutDetail(waited.host)})`,
            );
          }
          return {
            host_id: waited.host.id,
            op_id: op.op_id,
            status: summary.status,
            waited: true,
          };
        });
      },
    );

  host
    .command("stop <host>")
    .description("stop a host")
    .option("--skip-backups", "skip creating backups before stop")
    .option("--wait", "wait for completion")
    .action(
      async (
        hostIdentifier: string,
        opts: { skipBackups?: boolean; wait?: boolean },
        command: Command,
      ) => {
        await withContext(command, "host stop", async (ctx) => {
          const h = await resolveHostTarget(ctx, hostIdentifier);
          const op = await ctx.hub.hosts.stopHost({
            id: h.id,
            skip_backups: !!opts.skipBackups,
          });
          if (!opts.wait) {
            return {
              host_id: h.id,
              op_id: op.op_id,
              status: "queued",
            };
          }
          const summary = await waitForLro(ctx, op.op_id, {
            timeoutMs: ctx.timeoutMs,
            pollMs: ctx.pollMs,
            scope: { type: "host", id: h.id },
          });
          if (summary.timedOut) {
            throw new Error(
              `host stop timed out (op=${op.op_id}, last_status=${summary.status})`,
            );
          }
          if (summary.status !== "succeeded") {
            throw new Error(
              `host stop failed: status=${summary.status} error=${summary.error ?? "unknown"}`,
            );
          }
          return {
            host_id: h.id,
            op_id: op.op_id,
            status: summary.status,
          };
        });
      },
    );

  host
    .command("restart <host>")
    .description("restart a host")
    .option("--mode <mode>", "restart mode: reboot or hard", "reboot")
    .option("--hard", "same as --mode hard")
    .option("--wait", "wait for completion")
    .action(
      async (
        hostIdentifier: string,
        opts: { mode?: string; hard?: boolean; wait?: boolean },
        command: Command,
      ) => {
        await withContext(command, "host restart", async (ctx) => {
          const h = await resolveHostTarget(ctx, hostIdentifier);
          const modeRaw = `${opts.mode ?? "reboot"}`.trim().toLowerCase();
          const mode = opts.hard ? "hard" : modeRaw;
          if (mode !== "reboot" && mode !== "hard") {
            throw new Error(
              `invalid --mode '${opts.mode}' (expected reboot or hard)`,
            );
          }
          const op = await ctx.hub.hosts.restartHost({
            id: h.id,
            mode,
          });
          if (!opts.wait) {
            return {
              host_id: h.id,
              op_id: op.op_id,
              mode,
              status: "queued",
            };
          }
          const waitStarted = Date.now();
          const summary = await waitForLro(ctx, op.op_id, {
            timeoutMs: ctx.timeoutMs,
            pollMs: ctx.pollMs,
            scope: { type: "host", id: h.id },
          });
          if (summary.timedOut) {
            throw new Error(
              `host restart timed out (op=${op.op_id}, last_status=${summary.status})`,
            );
          }
          if (summary.status !== "succeeded") {
            throw new Error(
              `host restart failed: status=${summary.status} error=${summary.error ?? "unknown"}`,
            );
          }
          const progressReporter = createHostProgressReporter(ctx);
          const waited = await waitForHostCreateReady(ctx, h.id, {
            timeoutMs: Math.max(
              ctx.pollMs,
              ctx.timeoutMs - (Date.now() - waitStarted),
            ),
            pollMs: ctx.pollMs,
            onProgress: progressReporter,
          });
          if (waited.timedOut) {
            throw new Error(
              `host restart timed out after ${ctx.timeoutMs}ms (op=${op.op_id}, last_status=${waited.host.status ?? "unknown"}${formatBootstrapTimeoutDetail(waited.host)})`,
            );
          }
          return {
            host_id: waited.host.id,
            op_id: op.op_id,
            mode,
            status: summary.status,
            waited: true,
          };
        });
      },
    );

  host
    .command("drain <host>")
    .description("move all projects off a host (or unassign with --force)")
    .option(
      "--dest-host <host>",
      "destination host id or name (default: auto-select)",
    )
    .option(
      "--force",
      "force drain by setting host_id=null on assigned projects",
    )
    .option(
      "--parallel <n>",
      "number of project moves to run concurrently (default: 10; non-admin max: 15)",
    )
    .option(
      "--allow-offline",
      "allow moves when source host is offline and backups may be stale",
    )
    .option("--wait", "wait for completion")
    .action(
      async (
        hostIdentifier: string,
        opts: {
          destHost?: string;
          force?: boolean;
          parallel?: string;
          allowOffline?: boolean;
          wait?: boolean;
        },
        command: Command,
      ) => {
        await withContext(command, "host drain", async (ctx) => {
          const source = await resolveHostTarget(ctx, hostIdentifier);
          const dest = opts.destHost
            ? await resolveHostTarget(ctx, opts.destHost)
            : null;
          let requestedParallel: number | undefined;
          if (opts.parallel != null) {
            const parsedParallel = Math.floor(Number(opts.parallel));
            if (!Number.isFinite(parsedParallel) || parsedParallel < 1) {
              throw new Error("--parallel must be a positive integer");
            }
            requestedParallel = parsedParallel;
          }
          if (dest && dest.id === source.id) {
            throw new Error("destination host must differ from source host");
          }

          const op = await ctx.hub.hosts.drainHost({
            id: source.id,
            ...(dest ? { dest_host_id: dest.id } : {}),
            force: !!opts.force,
            allow_offline: !!opts.allowOffline,
            ...(requestedParallel != null
              ? { parallel: requestedParallel }
              : {}),
          });

          if (!opts.wait) {
            return {
              host_id: source.id,
              op_id: op.op_id,
              status: "queued",
              mode: opts.force ? "force" : "move",
              dest_host_id: dest?.id ?? null,
              parallel: requestedParallel ?? 10,
            };
          }

          const summary = await waitForLro(ctx, op.op_id, {
            timeoutMs: ctx.timeoutMs,
            pollMs: ctx.pollMs,
            scope: { type: "host", id: source.id },
          });
          if (summary.timedOut) {
            throw new Error(
              `host drain timed out (op=${op.op_id}, last_status=${summary.status})`,
            );
          }
          if (summary.status !== "succeeded") {
            throw new Error(
              `host drain failed: status=${summary.status} error=${summary.error ?? "unknown"}`,
            );
          }
          const final = await ctx.hub.lro.get({ op_id: op.op_id });
          return {
            host_id: source.id,
            op_id: op.op_id,
            status: summary.status,
            mode: opts.force ? "force" : "move",
            dest_host_id: dest?.id ?? null,
            drain: final?.result?.drain ?? null,
            parallel: requestedParallel ?? 10,
          };
        });
      },
    );

  host
    .command("delete <host>")
    .description("deprovision a host")
    .option("--skip-backups", "skip creating backups before deprovision")
    .option("--wait", "wait for completion")
    .action(
      async (
        hostIdentifier: string,
        opts: { skipBackups?: boolean; wait?: boolean },
        command: Command,
      ) => {
        await withContext(command, "host delete", async (ctx) => {
          const h = await resolveHostTarget(ctx, hostIdentifier);
          const op = await ctx.hub.hosts.deleteHost({
            id: h.id,
            skip_backups: !!opts.skipBackups,
          });
          if (!opts.wait) {
            return {
              host_id: h.id,
              op_id: op.op_id,
              status: "queued",
            };
          }
          const summary = await waitForLro(ctx, op.op_id, {
            timeoutMs: ctx.timeoutMs,
            pollMs: ctx.pollMs,
            scope: { type: "host", id: h.id },
          });
          if (summary.timedOut) {
            throw new Error(
              `host delete timed out (op=${op.op_id}, last_status=${summary.status})`,
            );
          }
          if (summary.status !== "succeeded") {
            throw new Error(
              `host delete failed: status=${summary.status} error=${summary.error ?? "unknown"}`,
            );
          }
          return {
            host_id: h.id,
            op_id: op.op_id,
            status: summary.status,
          };
        });
      },
    );

  host
    .command("deletion-protection <host> <state>")
    .description("enable or disable host deletion protection")
    .option(
      "--browser-id <id>",
      "browser session id for fresh-auth checks; defaults to COCALC_BROWSER_ID",
    )
    .action(
      async (
        hostIdentifier: string,
        state: string,
        opts: { browserId?: string },
        command: Command,
      ) => {
        await withContext(command, "host deletion-protection", async (ctx) => {
          const h = await resolveHostTarget(ctx, hostIdentifier);
          const normalized = state.trim().toLowerCase();
          const enabled =
            normalized === "on" ||
            normalized === "true" ||
            normalized === "enable" ||
            normalized === "enabled";
          const disabled =
            normalized === "off" ||
            normalized === "false" ||
            normalized === "disable" ||
            normalized === "disabled";
          if (!enabled && !disabled) {
            throw new Error("state must be one of: on, off");
          }
          const browserId =
            `${opts.browserId ?? process.env.COCALC_BROWSER_ID ?? ""}`.trim();
          const updated = await ctx.hub.hosts.setHostDeletionProtection({
            id: h.id,
            enabled,
            ...(browserId ? { browser_id: browserId } : undefined),
          });
          return {
            host_id: updated.id,
            name: updated.name ?? "",
            deletion_protection: updated.deletion_protection === true,
          };
        });
      },
    );

  host
    .command("resolve-connection <host>")
    .description("resolve host connection info")
    .action(async (hostIdentifier: string, command: Command) => {
      await withContext(command, "host resolve-connection", async (ctx) => {
        const h = await resolveHost(ctx, hostIdentifier);
        return await ctx.hub.hosts.resolveHostConnection({ host_id: h.id });
      });
    });

  host
    .command("issue-http-token")
    .description("issue a project-host HTTP auth token")
    .requiredOption("--host <host>", "host id or name")
    .option("--project <project>", "project id or name")
    .option("--ttl <seconds>", "token TTL in seconds")
    .action(
      async (
        opts: { host: string; project?: string; ttl?: string },
        command: Command,
      ) => {
        await withContext(command, "host issue-http-token", async (ctx) => {
          const h = await resolveHost(ctx, opts.host);
          const ws = opts.project
            ? await resolveProject(ctx, opts.project)
            : null;
          const ttl = opts.ttl ? Number(opts.ttl) : undefined;
          const token = await ctx.hub.hosts.issueProjectHostAuthToken({
            host_id: h.id,
            project_id: ws?.project_id,
            ttl_seconds: ttl,
          });
          return {
            host_id: token.host_id,
            project_id: ws?.project_id ?? null,
            token: token.token,
            expires_at: token.expires_at,
          };
        });
      },
    );

  return host;
}
