import assert from "node:assert/strict";
import test from "node:test";
import { Command } from "commander";

import { HOST_RUNTIME_LOG_SOURCES } from "@cocalc/conat/project-host/api";
import {
  acpWorkerVersionsFromDeployStatus,
  hostDisplayStatus,
  registerHostCommand,
  type HostCommandDeps,
} from "./host";
import {
  HostAdminViewRequiredError,
  HostNotFoundError,
  NOT_VISIBLE_HOST_LABEL,
  resolveHost as resolveHostCore,
  resolveHostTarget as resolveHostTargetCore,
} from "../core/project-resolve";

type Capture = {
  data?: any;
  upgrades: string[];
  hostRootfsImageRequests?: string[];
  hostProjectsRequests?: Array<{
    id: string;
    limit?: number;
    cursor?: string;
    risk_only?: boolean;
    state_filter?: string;
    project_state?: string;
  }>;
  upgradeRequests?: Array<{
    id: string;
    targets: any[];
    base_url?: string;
    align_runtime_stack?: boolean;
    record_runtime_deployments?: boolean;
  }>;
  fleetRolloutRequests?: Array<Record<string, any>>;
  reconciles: string[];
  reconcileRequests?: Array<{
    id: string;
    force_bootstrap?: boolean;
    bootstrap_scope?: "full" | "helpers" | "environment";
  }>;
  rollouts: Array<{
    id: string;
    components: string[];
    desired_version?: string;
    record_runtime_deployments?: boolean;
    reason?: string;
  }>;
  runtimeDeploymentReconciles: Array<{
    id: string;
    components?: string[];
    reason?: string;
  }>;
  hostProjectStops?: Array<{
    id: string;
    state_filter?: string;
    project_state?: string;
    free_only?: boolean;
    parallel?: number;
  }>;
  hostProjectRestarts?: Array<{
    id: string;
    state_filter?: string;
    project_state?: string;
    parallel?: number;
  }>;
  hostProjectBackups?: Array<{
    id: string;
    parallel?: number;
  }>;
  runtimeDeploymentRollbacks?: Array<{
    id: string;
    target_type: string;
    target: string;
    version?: string;
    last_known_good?: boolean;
    reason?: string;
  }>;
  runtimeDeploymentStatusRequests: string[];
  runtimeDeploymentStatusError?: Error;
  runtimeDeploymentSetRequests: Array<{
    scope_type: string;
    id?: string;
    deployments: any[];
    replace?: boolean;
    align_runtime_stack?: boolean;
  }>;
  hostRuntimeLogRequests?: Array<{
    id: string;
    lines?: number;
    source?: string;
  }>;
  lroListRequests?: Array<{
    scope_type: string;
    scope_id: string;
    include_completed?: boolean;
  }>;
  rehomeRequests?: Array<{
    id: string;
    dest_bay_id: string;
    reason?: string;
    campaign_id?: string;
  }>;
  sshTrustRequests?: Array<{
    id: string;
  }>;
  hostSshKeyInstallRequests?: Array<{
    id: string;
    public_key: string;
    user?: string;
  }>;
  hostMachineUpdates?: Array<Record<string, any>>;
  hostMetricsHistoryRequests?: Array<{
    id: string;
    window_minutes?: number;
    max_points?: number;
  }>;
};

function withConsoleCapture(fn: () => Promise<void> | void): Promise<string> {
  const lines: string[] = [];
  const original = console.log;
  console.log = (...args: any[]) => {
    lines.push(args.map((x) => `${x ?? ""}`).join(" "));
  };
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      console.log = original;
    })
    .then(() => lines.join("\n"));
}

function withStderrCapture(fn: () => Promise<void> | void): Promise<string> {
  const lines: string[] = [];
  const original = process.stderr.write.bind(process.stderr);
  (process.stderr.write as any) = (
    chunk: any,
    encoding?: BufferEncoding | ((err?: Error | null) => void),
    cb?: (err?: Error | null) => void,
  ) => {
    lines.push(Buffer.isBuffer(chunk) ? chunk.toString("utf8") : `${chunk}`);
    const callback = typeof encoding === "function" ? encoding : cb;
    callback?.(null);
    return true;
  };
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      (process.stderr.write as any) = original;
    })
    .then(() => lines.join(""));
}

function makeDeps(
  capture: Capture,
  overrides: Partial<HostCommandDeps> = {},
  ctxGlobals: {
    json?: boolean;
    output?: "table" | "json";
    hostSshNetwork?: string;
  } = {
    json: true,
    output: "json",
  },
): HostCommandDeps {
  capture.runtimeDeploymentRollbacks ??= [];
  capture.reconcileRequests ??= [];
  capture.upgradeRequests ??= [];
  capture.fleetRolloutRequests ??= [];
  capture.hostRootfsImageRequests ??= [];
  capture.hostProjectsRequests ??= [];
  capture.hostProjectStops ??= [];
  capture.hostProjectRestarts ??= [];
  capture.hostProjectBackups ??= [];
  capture.lroListRequests ??= [];
  capture.rehomeRequests ??= [];
  capture.sshTrustRequests ??= [];
  capture.hostSshKeyInstallRequests ??= [];
  capture.hostRuntimeLogRequests ??= [];
  capture.hostMachineUpdates ??= [];
  capture.hostMetricsHistoryRequests ??= [];
  return {
    withContext: async (_command, _label, fn) => {
      const ctx = {
        apiBaseUrl: "https://lite2.cocalc.ai",
        timeoutMs: 600_000,
        pollMs: 1,
        globals: ctxGlobals,
        hub: {
          hosts: {
            listHostRootfsImages: async ({ id }) => {
              capture.hostRootfsImageRequests!.push(id);
              return [
                {
                  image: "cocalc.local/rootfs/example",
                  cache_path: "/mnt/cocalc/data/cache/images/example",
                  size_bytes: 3 * 1024 * 1024 * 1024,
                  cached_at: "2026-04-15T03:00:00.000Z",
                  project_count: 2,
                  running_project_count: 1,
                  project_ids: ["proj-1", "proj-2"],
                  running_project_ids: ["proj-1"],
                  managed: true,
                  release_gc_status: "active",
                  centrally_deleted: false,
                  host_gc_eligible: false,
                },
                {
                  image: "docker.io/ubuntu:26.04",
                  cache_path: "/mnt/cocalc/data/cache/images/ubuntu",
                  size_bytes: 512 * 1024 * 1024,
                  cached_at: "2026-04-14T01:00:00.000Z",
                  project_count: 0,
                  running_project_count: 0,
                  project_ids: [],
                  running_project_ids: [],
                  managed: false,
                  centrally_deleted: false,
                  host_gc_eligible: true,
                },
              ];
            },
            listHostProjects: async ({
              id,
              limit,
              cursor,
              risk_only,
              state_filter,
              project_state,
            }) => {
              capture.hostProjectsRequests!.push({
                id,
                limit,
                cursor,
                risk_only,
                state_filter,
                project_state,
              });
              return {
                rows: [
                  {
                    project_id: "proj-1",
                    title: "Alpha Project",
                    state: "running",
                    provisioned: true,
                    last_edited: "2026-04-15T01:00:00.000Z",
                    last_backup: "2026-04-15T00:00:00.000Z",
                    needs_backup: true,
                    collab_count: 3,
                  },
                ],
                summary: {
                  total: 1,
                  provisioned: 1,
                  running: 1,
                  provisioned_up_to_date: 0,
                  provisioned_needs_backup: 1,
                },
                next_cursor: "cursor-1",
                host_last_seen: "2026-04-15T02:00:00.000Z",
              };
            },
            upgradeHostSoftware: async ({
              id,
              targets,
              base_url,
              align_runtime_stack,
              record_runtime_deployments,
            }) => {
              capture.upgrades.push(id);
              capture.upgradeRequests!.push({
                id,
                targets,
                base_url,
                align_runtime_stack,
                ...(record_runtime_deployments == null
                  ? {}
                  : { record_runtime_deployments }),
              });
              return { op_id: `op-${id}` };
            },
            rolloutHostRuntimeFleet: async (request) => {
              capture.fleetRolloutRequests!.push(request);
              return {
                op_id: "fleet-op-1",
                scope_type: "hub",
                scope_id: "fleet-scope-1",
                service: "persist",
                stream_name: "lro-fleet-op-1",
                kind: "host-runtime-fleet-rollout",
                host_ids: request.host_ids,
              };
            },
            reconcileHostSoftware: async ({
              id,
              force_bootstrap,
              bootstrap_scope,
            }) => {
              capture.reconciles.push(id);
              capture.reconcileRequests!.push({
                id,
                force_bootstrap,
                ...(bootstrap_scope ? { bootstrap_scope } : {}),
              });
              return { op_id: `reconcile-${id}` };
            },
            rolloutHostManagedComponents: async ({
              id,
              components,
              desired_version,
              record_runtime_deployments,
              reason,
            }) => {
              capture.rollouts.push({
                id,
                components,
                desired_version,
                record_runtime_deployments,
                reason,
              });
              return { op_id: `rollout-${id}` };
            },
            reconcileHostRuntimeDeployments: async ({
              id,
              components,
              reason,
            }) => {
              capture.runtimeDeploymentReconciles.push({
                id,
                components,
                reason,
              });
              return { op_id: `deploy-reconcile-${id}` };
            },
            stopHostProjects: async ({
              id,
              state_filter,
              project_state,
              free_only,
              parallel,
            }) => {
              capture.hostProjectStops!.push({
                id,
                state_filter,
                project_state,
                free_only,
                parallel,
              });
              return { op_id: `stop-projects-${id}` };
            },
            restartHostProjects: async ({
              id,
              state_filter,
              project_state,
              parallel,
            }) => {
              capture.hostProjectRestarts!.push({
                id,
                state_filter,
                project_state,
                parallel,
              });
              return { op_id: `restart-projects-${id}` };
            },
            backupHostProjects: async ({ id, parallel }) => {
              capture.hostProjectBackups!.push({
                id,
                parallel,
              });
              return { op_id: `backup-projects-${id}` };
            },
            rehomeHost: async ({ id, dest_bay_id, reason, campaign_id }) => {
              capture.rehomeRequests!.push({
                id,
                dest_bay_id,
                reason,
                campaign_id,
              });
              return {
                op_id: `rehome-${id}`,
                host_id: id,
                previous_bay_id: "bay-0",
                owning_bay_id: dest_bay_id,
                operation_stage: "complete",
                operation_status: "succeeded",
                status: "rehomed",
              };
            },
            ensureHostOwnerSshTrust: async ({ id }) => {
              capture.sshTrustRequests!.push({ id });
              return {
                host_id: id,
                bay_id: "bay-0",
                public_key: "ssh-ed25519 AAAATEST cocalc-host-owner",
                host_control_attempted: true,
                host_control_succeeded: false,
                cloud_provider_attempted: true,
                cloud_provider_succeeded: true,
              };
            },
            addHostSshAuthorizedKey: async ({ id, public_key, user }) => {
              capture.hostSshKeyInstallRequests!.push({ id, public_key, user });
              return {
                host_id: id,
                user: user ?? "ubuntu",
                home: `/home/${user ?? "ubuntu"}`,
                path: `/home/${user ?? "ubuntu"}/.ssh/authorized_keys`,
                keys: [public_key],
                added: true,
              };
            },
            getHostRehomeOperation: async ({ op_id }) => ({
              op_id,
              host_id: "host-1",
              source_bay_id: "bay-0",
              dest_bay_id: "bay-1",
              status: "succeeded",
              stage: "complete",
              attempt: 1,
            }),
            reconcileHostRehome: async ({ op_id }) => ({
              op_id,
              host_id: "host-1",
              previous_bay_id: "bay-0",
              owning_bay_id: "bay-1",
              operation_stage: "complete",
              operation_status: "succeeded",
              status: "rehomed",
            }),
            getHostRuntimeLog: async ({ id, lines, source }) => {
              capture.hostRuntimeLogRequests!.push({ id, lines, source });
              return {
                host_id: id,
                source: source ?? "project-host",
                lines: lines ?? 200,
                text: `${source ?? "project-host"} recent log line\n`,
              };
            },
            rollbackHostRuntimeDeployments: async ({
              id,
              target_type,
              target,
              version,
              last_known_good,
              reason,
            }) => {
              capture.runtimeDeploymentRollbacks!.push({
                id,
                target_type,
                target,
                version,
                last_known_good,
                reason,
              });
              return { op_id: `deploy-rollback-${id}` };
            },
            getHostRuntimeDeploymentStatus: async ({ id }) => {
              capture.runtimeDeploymentStatusRequests.push(id);
              if (capture.runtimeDeploymentStatusError != null) {
                throw capture.runtimeDeploymentStatusError;
              }
              return {
                host_id: id,
                configured: [
                  {
                    scope_type: "host",
                    scope_id: id,
                    host_id: id,
                    target_type: "artifact",
                    target: "project-host",
                    desired_version: "bundle-v1",
                    requested_by: "acct-1",
                    requested_at: "2026-04-15T00:00:00.000Z",
                    updated_at: "2026-04-15T00:00:00.000Z",
                  },
                  {
                    scope_type: "host",
                    scope_id: id,
                    host_id: id,
                    target_type: "component",
                    target: "acp-worker",
                    desired_version: "bundle-v1",
                    rollout_policy: "drain_then_replace",
                    requested_by: "acct-1",
                    requested_at: "2026-04-15T00:00:00.000Z",
                    updated_at: "2026-04-15T00:00:00.000Z",
                  },
                ],
                effective: [
                  {
                    scope_type: "host",
                    scope_id: id,
                    host_id: id,
                    target_type: "artifact",
                    target: "project-host",
                    desired_version: "bundle-v1",
                    requested_by: "acct-1",
                    requested_at: "2026-04-15T00:00:00.000Z",
                    updated_at: "2026-04-15T00:00:00.000Z",
                  },
                  {
                    scope_type: "host",
                    scope_id: id,
                    host_id: id,
                    target_type: "component",
                    target: "acp-worker",
                    desired_version: "bundle-v1",
                    rollout_policy: "drain_then_replace",
                    requested_by: "acct-1",
                    requested_at: "2026-04-15T00:00:00.000Z",
                    updated_at: "2026-04-15T00:00:00.000Z",
                  },
                ],
                observed_components: [
                  {
                    component: "acp-worker",
                    artifact: "project-host",
                    upgrade_policy: "drain_then_replace",
                    enabled: true,
                    managed: true,
                    desired_version: "bundle-v1",
                    runtime_state: "running",
                    version_state: "aligned",
                    running_versions: ["bundle-v1"],
                    running_pids: [1234],
                  },
                ],
                observed_artifacts: [
                  {
                    artifact: "project-host",
                    current_version: "bundle-v1",
                    current_build_id: "build-bundle-v1",
                    installed_versions: ["bundle-v1", "bundle-v0"],
                    referenced_versions: [
                      { version: "bundle-v1", project_count: 2 },
                    ],
                  },
                ],
                observed_host_agent: {
                  project_host: {
                    last_known_good_version: "bundle-v1",
                    pending_rollout: {
                      target_version: "bundle-v2",
                      previous_version: "bundle-v1",
                      started_at: "2026-04-16T06:14:11.396Z",
                      deadline_at: "2026-04-16T06:14:31.396Z",
                    },
                    last_automatic_rollback: {
                      target_version: "bundle-v2",
                      rollback_version: "bundle-v1",
                      started_at: "2026-04-16T06:14:11.396Z",
                      finished_at: "2026-04-16T06:14:33.539Z",
                      reason: "health_deadline_exceeded",
                    },
                  },
                },
                observed_targets: [
                  {
                    target_type: "artifact",
                    target: "project-host",
                    desired_version: "bundle-v1",
                    observed_version_state: "aligned",
                    current_version: "bundle-v1",
                    current_build_id: "build-bundle-v1",
                    installed_versions: ["bundle-v1", "bundle-v0"],
                  },
                  {
                    target_type: "component",
                    target: "acp-worker",
                    desired_version: "bundle-v1",
                    rollout_policy: "drain_then_replace",
                    observed_runtime_state: "running",
                    observed_version_state: "aligned",
                    running_versions: ["bundle-v1"],
                    running_pids: [1234],
                    enabled: true,
                    managed: true,
                  },
                ],
                rollback_targets: [
                  {
                    target_type: "artifact",
                    target: "project-host",
                    artifact: "project-host",
                    desired_version: "bundle-v1",
                    current_version: "bundle-v1",
                    previous_version: "bundle-v0",
                    last_known_good_version: "bundle-v0",
                    retained_versions: ["bundle-v1", "bundle-v0"],
                  },
                  {
                    target_type: "component",
                    target: "acp-worker",
                    artifact: "project-host",
                    desired_version: "bundle-v1",
                    current_version: "bundle-v1",
                    previous_version: "bundle-v0",
                    last_known_good_version: "bundle-v0",
                    retained_versions: ["bundle-v1", "bundle-v0"],
                  },
                ],
              };
            },
            setHostRuntimeDeployments: async ({
              scope_type,
              id,
              deployments,
              replace,
              align_runtime_stack,
            }) => {
              capture.runtimeDeploymentSetRequests.push({
                scope_type,
                id,
                deployments,
                replace,
                ...(align_runtime_stack == null ? {} : { align_runtime_stack }),
              });
              return deployments.map((deployment) => ({
                scope_type,
                scope_id: scope_type === "global" ? "global" : id,
                host_id: id,
                requested_by: "acct-1",
                requested_at: "2026-04-15T00:00:00.000Z",
                updated_at: "2026-04-15T00:00:00.000Z",
                ...deployment,
              }));
            },
            listHostRuntimeDeployments: async ({ scope_type, id }) => {
              if (scope_type === "global") {
                return [
                  {
                    scope_type: "global",
                    scope_id: "global",
                    target_type: "artifact",
                    target: "project-host",
                    desired_version: "bundle-v2",
                    requested_by: "acct-1",
                    requested_at: "2026-04-15T00:00:00.000Z",
                    updated_at: "2026-04-15T00:00:00.000Z",
                  },
                ];
              }
              return [
                {
                  scope_type: "host",
                  scope_id: id,
                  host_id: id,
                  target_type: "artifact",
                  target: "project-host",
                  desired_version: "bundle-v1",
                  rollout_reason: "automatic_project_host_local_rollback",
                  requested_by: "acct-1",
                  requested_at: "2026-04-15T00:00:00.000Z",
                  updated_at: "2026-04-15T00:00:00.000Z",
                },
                {
                  scope_type: "host",
                  scope_id: id,
                  host_id: id,
                  target_type: "component",
                  target: "acp-worker",
                  desired_version: "bundle-v1",
                  rollout_policy: "drain_then_replace",
                  requested_by: "acct-1",
                  requested_at: "2026-04-15T00:00:00.000Z",
                  updated_at: "2026-04-15T00:00:00.000Z",
                },
              ];
            },
            getHostMetricsHistory: async (opts) => {
              capture.hostMetricsHistoryRequests!.push(opts);
              return {
                window_minutes: opts?.window_minutes ?? 60,
                point_count: 0,
                points: [],
                derived: {
                  window_minutes: opts?.window_minutes ?? 60,
                  disk: { level: "healthy" },
                  metadata: {
                    level: "warning",
                    reason: "metadata usage is high",
                  },
                  alerts: [
                    {
                      kind: "metadata",
                      level: "warning",
                      message: "metadata usage is high",
                    },
                  ],
                  admission_allowed: true,
                  auto_grow_recommended: false,
                },
              };
            },
            updateHostMachine: async (request) => {
              capture.hostMachineUpdates!.push(request);
              return {
                id: request.id,
                name: `host-${request.id}`,
                status: "running",
                machine: {
                  cloud: "nebius",
                  machine_type: request.machine_type,
                  disk_gb: request.disk_gb,
                  shared_disk_gb: request.delete_shared_scratch
                    ? undefined
                    : request.shared_disk_gb,
                  shared_disk_type: request.delete_shared_scratch
                    ? undefined
                    : request.shared_disk_type,
                  metadata: request.delete_shared_scratch
                    ? {}
                    : {
                        shared_disk_mount: "/mnt/cocalc-scratch",
                        shared_disk_filesystem: "ext4",
                      },
                },
                runtime: request.delete_shared_scratch
                  ? { metadata: {} }
                  : {
                      metadata: {
                        diskIds: { scratch: "scratch-disk" },
                        scratchDiskTypeCode:
                          request.shared_disk_type === "balanced" ? 3 : 1,
                        shared_disk_id: "scratch-disk",
                        shared_disk_name: "host-scratch",
                      },
                    },
              };
            },
          },
          lro: {
            list: async ({ scope_type, scope_id, include_completed }) => {
              capture.lroListRequests!.push({
                scope_type,
                scope_id,
                include_completed,
              });
              return [
                {
                  op_id: "op-upgrade-1",
                  kind: "host-upgrade-software",
                  status: "succeeded",
                  input: {
                    targets: [{ artifact: "project-host", channel: "latest" }],
                  },
                  error: null,
                  created_at: "2026-04-18T00:00:00.000Z",
                  started_at: "2026-04-18T00:00:01.000Z",
                  finished_at: "2026-04-18T00:00:10.000Z",
                },
                {
                  op_id: "op-rollback-1",
                  kind: "host-rollback-runtime-deployments",
                  status: "failed",
                  input: {
                    target_type: "component",
                    target: "acp-worker",
                    version: "bundle-v0",
                    reason: "test rollback",
                  },
                  error: "boom",
                  created_at: "2026-04-18T01:00:00.000Z",
                  started_at: "2026-04-18T01:00:01.000Z",
                  finished_at: "2026-04-18T01:00:05.000Z",
                },
                {
                  op_id: "op-host-stop-1",
                  kind: "host-stop",
                  status: "succeeded",
                  input: {},
                  error: null,
                  created_at: "2026-04-18T02:00:00.000Z",
                  started_at: null,
                  finished_at: null,
                },
              ];
            },
            get: async ({ op_id }) => ({
              result: `${op_id}`.startsWith("deploy-rollback-")
                ? {
                    host_id: `${op_id}`.replace(/^deploy-rollback-/, ""),
                    target_type: "component",
                    target: "acp-worker",
                    rollback_version: "bundle-v0",
                  }
                : undefined,
            }),
          },
        },
      };
      capture.data = await fn(ctx);
    },
    listHosts: async () => [],
    resolveHost: async (_ctx, host) => ({
      id: host,
      name: `host-${host}`,
      status: "running",
      last_seen: new Date().toISOString(),
    }),
    resolveHostTarget: async (_ctx, host) => ({
      kind: "host-target",
      id: host,
      name: `host-${host}`,
      bay_id: null,
      visible: true,
      visibility: "admin",
    }),
    normalizeHostProviderValue: (value) => value,
    summarizeHostCatalogEntries: (value) => value,
    emitProjectFileCatHumanContent: () => undefined,
    parseHostSoftwareArtifactsOption: (value) =>
      value && value.length ? value : ["project-host", "project", "tools"],
    parseHostSoftwareChannelsOption: (value) => value ?? ["latest"],
    waitForLro: async (_ctx, op_id) => {
      if (`${op_id}`.startsWith("stop-projects-")) {
        return {
          op_id,
          status: "succeeded",
          timedOut: false,
          error: undefined,
          result: {
            host_id: `${op_id}`.replace(/^stop-projects-/, ""),
            action: "stop",
            total: 2,
            succeeded: 2,
            failed: 0,
            skipped: 0,
          },
        };
      }
      if (`${op_id}`.startsWith("restart-projects-")) {
        return {
          op_id,
          status: "succeeded",
          timedOut: false,
          error: undefined,
          result: {
            host_id: `${op_id}`.replace(/^restart-projects-/, ""),
            action: "restart",
            total: 2,
            succeeded: 2,
            failed: 0,
            skipped: 0,
          },
        };
      }
      if (`${op_id}`.startsWith("backup-projects-")) {
        return {
          op_id,
          status: "succeeded",
          timedOut: false,
          error: undefined,
          result: {
            host_id: `${op_id}`.replace(/^backup-projects-/, ""),
            total: 3,
            backup_total: 2,
            succeeded: 2,
            failed: 0,
            skipped: 1,
          },
        };
      }
      if (`${op_id}`.startsWith("deploy-reconcile-")) {
        return {
          op_id,
          status: "succeeded",
          timedOut: false,
          error: undefined,
          result: {
            host_id: `${op_id}`.replace(/^deploy-reconcile-/, ""),
            requested_components: ["acp-worker"],
            reconciled_components: ["acp-worker"],
            decisions: [
              {
                component: "acp-worker",
                decision: "rollout",
                reason: "drifted",
              },
            ],
          },
        };
      }
      return {
        op_id,
        status: "succeeded",
        timedOut: false,
        error: undefined,
      };
    },
    ensureSyncKeyPair: async () => undefined,
    resolveHostSshEndpoint: async () => undefined,
    expandUserPath: (value) => value,
    parseHostMachineJson: (value) => value,
    parseOptionalPositiveInteger: (value) =>
      value == null ? undefined : Number(value),
    inferRegionFromZone: () => undefined,
    HOST_CREATE_DISK_TYPES: [],
    HOST_CREATE_STORAGE_MODES: [],
    waitForHostCreateReady: async () => undefined,
    resolveProject: async () => undefined,
    ...overrides,
  };
}

test("host upgrade --all-online targets only online running hosts", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const deps = makeDeps(capture, {
    listHosts: async () => [
      {
        id: "online-1",
        name: "online-1",
        status: "running",
        last_seen: new Date().toISOString(),
      },
      {
        id: "stale-1",
        name: "stale-1",
        status: "running",
        last_seen: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
      },
      {
        id: "off-1",
        name: "off-1",
        status: "off",
        last_seen: new Date().toISOString(),
      },
    ],
  });
  const program = new Command();
  registerHostCommand(program, deps);

  await program.parseAsync([
    "node",
    "test",
    "host",
    "upgrade",
    "--all-online",
    "--hub-source",
  ]);

  assert.deepEqual(capture.upgrades, ["online-1"]);
  assert.equal(capture.data.status, "queued");
  assert.equal(capture.data.host_id, "online-1");
});

test("host scratch set grows existing shared scratch without sending disk type", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const deps = makeDeps(capture, {
    resolveHost: async (_ctx, host) => ({
      id: host,
      name: `host-${host}`,
      status: "running",
      machine: {
        cloud: "nebius",
        shared_disk_gb: 100,
        shared_disk_type: "balanced",
      },
    }),
  });
  const program = new Command();
  registerHostCommand(program, deps);

  await program.parseAsync([
    "node",
    "test",
    "host",
    "scratch",
    "set",
    "host-1",
    "--size-gb",
    "200",
    "--type",
    "ssd",
  ]);

  assert.equal(capture.hostMachineUpdates?.[0]?.id, "host-1");
  assert.equal(capture.hostMachineUpdates?.[0]?.shared_disk_gb, 279);
  assert.equal(capture.hostMachineUpdates?.[0]?.shared_disk_type, undefined);
  assert.equal(capture.data.host_id, "host-1");
  assert.equal(capture.data.requested_shared_disk_gb, 200);
  assert.equal(capture.data.normalized_shared_disk_gb, 279);
});

test("host machine-type updates a resolved host through the validated API", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const deps = makeDeps(capture, {
    resolveHost: async () => ({
      id: "host-id",
      name: "oceania-1",
      status: "off",
    }),
  });
  const program = new Command();
  registerHostCommand(program, deps);

  await program.parseAsync([
    "node",
    "test",
    "host",
    "machine-type",
    "oceania-1",
    "t2d-standard-16",
  ]);

  assert.deepEqual(capture.hostMachineUpdates?.[0], {
    id: "host-id",
    machine_type: "t2d-standard-16",
  });
  assert.equal(capture.data.host_id, "host-id");
  assert.equal(capture.data.machine_type, "t2d-standard-16");
});

test("host disk-size grows a resolved host through the validated API", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const deps = makeDeps(capture, {
    resolveHost: async () => ({
      id: "host-id",
      name: "asia-3",
      status: "running",
      machine: { disk_gb: 250 },
    }),
  });
  const program = new Command();
  registerHostCommand(program, deps);

  await program.parseAsync([
    "node",
    "test",
    "host",
    "disk-size",
    "asia-3",
    "310",
  ]);

  assert.deepEqual(capture.hostMachineUpdates?.[0], {
    id: "host-id",
    disk_gb: 310,
  });
  assert.equal(capture.data.host_id, "host-id");
  assert.equal(capture.data.disk_gb, 310);
});

test("host funding-mode updates a resolved stopped host", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const deps = makeDeps(capture, {
    resolveHost: async () => ({
      id: "host-id",
      name: "customer-host",
      status: "off",
    }),
  });
  const program = new Command();
  registerHostCommand(program, deps);

  await program.parseAsync([
    "node",
    "test",
    "host",
    "funding-mode",
    "customer-host",
    "account-postpaid",
  ]);

  assert.deepEqual(capture.hostMachineUpdates?.[0], {
    id: "host-id",
    funding_mode: "account-postpaid",
  });
  assert.equal(capture.data.host_id, "host-id");
});

test("host scratch delete requires confirmation and sends delete flag", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const program = new Command();
  registerHostCommand(program, makeDeps(capture));

  await program.parseAsync([
    "node",
    "test",
    "host",
    "scratch",
    "delete",
    "host-1",
    "--yes",
  ]);

  assert.equal(capture.hostMachineUpdates?.[0]?.id, "host-1");
  assert.equal(capture.hostMachineUpdates?.[0]?.delete_shared_scratch, true);
  assert.equal(capture.data.deleted_shared_scratch, true);
});

test("host upgrade accepts --artifact-version for explicit version pinning", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const program = new Command();
  registerHostCommand(program, makeDeps(capture));

  await program.parseAsync([
    "node",
    "test",
    "host",
    "upgrade",
    "host-1",
    "--artifact",
    "project-host",
    "--artifact-version",
    "bundle-v2",
  ]);

  assert.deepEqual(capture.upgradeRequests, [
    {
      id: "host-1",
      targets: [{ artifact: "project-host", version: "bundle-v2" }],
      base_url: undefined,
      align_runtime_stack: false,
    },
  ]);
  assert.equal(capture.data.host_id, "host-1");
  assert.equal(capture.data.status, "queued");
});

test("host upgrade can explicitly align the managed runtime stack", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const program = new Command();
  registerHostCommand(program, makeDeps(capture));

  await program.parseAsync([
    "node",
    "test",
    "host",
    "upgrade",
    "host-1",
    "--artifact",
    "project-host",
    "--align-runtime-stack",
  ]);

  assert.deepEqual(capture.upgradeRequests, [
    {
      id: "host-1",
      targets: [{ artifact: "project-host", channel: "latest" }],
      base_url: undefined,
      align_runtime_stack: true,
    },
  ]);
});

test("host upgrade --all-online --wait returns all successful hosts", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const waitScopes: any[] = [];
  const deps = makeDeps(capture, {
    listHosts: async () => [
      {
        id: "online-1",
        name: "online-1",
        status: "running",
        last_seen: new Date().toISOString(),
      },
      {
        id: "online-2",
        name: "online-2",
        status: "active",
        last_seen: new Date().toISOString(),
      },
    ],
    waitForLro: async (_ctx, op_id, opts) => {
      waitScopes.push({ op_id, scope: opts.scope });
      return { op_id, status: "succeeded", timedOut: false };
    },
  });
  const program = new Command();
  registerHostCommand(program, deps);

  await program.parseAsync([
    "node",
    "test",
    "host",
    "upgrade",
    "--all-online",
    "--wait",
  ]);

  assert.deepEqual(capture.upgrades, ["online-1", "online-2"]);
  assert.equal(capture.data.status, "succeeded");
  assert.equal(capture.data.count, 2);
  assert.equal(capture.data.hosts.length, 2);
  assert.deepEqual(waitScopes, [
    {
      op_id: "op-online-1",
      scope: { type: "host", id: "online-1" },
    },
    {
      op_id: "op-online-2",
      scope: { type: "host", id: "online-2" },
    },
  ]);
});

test("host upgrade can preserve existing desired deployment state", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const program = new Command();
  registerHostCommand(program, makeDeps(capture));

  await program.parseAsync([
    "node",
    "test",
    "host",
    "upgrade",
    "host-1",
    "--artifact",
    "tools",
    "--preserve-desired-state",
  ]);

  assert.deepEqual(capture.upgradeRequests, [
    {
      id: "host-1",
      targets: [{ artifact: "tools", channel: "latest" }],
      base_url: undefined,
      align_runtime_stack: false,
      record_runtime_deployments: false,
    },
  ]);
});

test("host upgrade preserves matching host exceptions during fleet installs", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const now = new Date().toISOString();
  const deps = makeDeps(capture, {
    listHosts: async () => [
      {
        id: "default-host",
        name: "default-host",
        status: "running",
        last_seen: now,
      },
      {
        id: "pinned-host",
        name: "pinned-host",
        status: "running",
        last_seen: now,
        runtime_exception_summary: {
          host_override_count: 1,
          host_override_targets: ["tools"],
        },
      },
    ],
  });
  const program = new Command();
  registerHostCommand(program, deps);

  await program.parseAsync([
    "node",
    "test",
    "host",
    "upgrade",
    "--all-online",
    "--artifact",
    "tools",
    "--preserve-desired-state",
  ]);

  assert.deepEqual(capture.upgrades, ["default-host"]);
  assert.deepEqual(capture.data.excluded_override_hosts, [
    { host_id: "pinned-host", name: "pinned-host" },
  ]);
});

test("host upgrade distinguishes component and artifact overrides with the same name", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const now = new Date().toISOString();
  const deps = makeDeps(capture, {
    listHosts: async () => [
      {
        id: "component-override-host",
        name: "component-override-host",
        status: "running",
        last_seen: now,
        runtime_exception_summary: {
          host_override_count: 1,
          host_override_targets: ["project-host"],
          host_overrides: [
            { target_type: "component", target: "project-host" },
          ],
        },
      },
      {
        id: "artifact-override-host",
        name: "artifact-override-host",
        status: "running",
        last_seen: now,
        runtime_exception_summary: {
          host_override_count: 1,
          host_override_targets: ["project-host"],
          host_overrides: [{ target_type: "artifact", target: "project-host" }],
        },
      },
    ],
  });
  const program = new Command();
  registerHostCommand(program, deps);

  await program.parseAsync([
    "node",
    "test",
    "host",
    "upgrade",
    "--all-online",
    "--artifact",
    "project-host",
    "--preserve-desired-state",
  ]);

  assert.deepEqual(capture.upgrades, ["component-override-host"]);
  assert.deepEqual(capture.data.excluded_override_hosts, [
    { host_id: "artifact-override-host", name: "artifact-override-host" },
  ]);
});

test("host deploy rollout-fleet queues one canary-first durable campaign", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const now = new Date().toISOString();
  const deps = makeDeps(capture, {
    listHosts: async () => [
      {
        id: "busy-host",
        name: "busy-host",
        status: "running",
        bay_id: "bay-1",
        last_seen: now,
        metrics: { current: { running_project_count: 12 } },
      },
      {
        id: "quiet-host",
        name: "quiet-host",
        status: "running",
        bay_id: "bay-1",
        last_seen: now,
        metrics: { current: { running_project_count: 1 } },
      },
      {
        id: "offline-host",
        name: "offline-host",
        status: "running",
        bay_id: "bay-1",
        last_seen: "2026-01-01T00:00:00.000Z",
      },
      {
        id: "pinned-host",
        name: "pinned-host",
        status: "running",
        bay_id: "bay-1",
        last_seen: now,
        runtime_exception_summary: {
          host_override_count: 1,
          host_override_targets: ["project-host"],
        },
      },
    ],
  });
  const program = new Command();
  registerHostCommand(program, deps);

  await program.parseAsync([
    "node",
    "test",
    "host",
    "deploy",
    "rollout-fleet",
    "--all-online",
    "--desired-version",
    "ph-v2",
    "--base-url",
    "https://software.example.test/software",
    "--max-concurrent",
    "2",
    "--canary-stabilize-seconds",
    "30",
    "--stabilize-seconds",
    "10",
    "--wait",
  ]);

  assert.deepEqual(capture.fleetRolloutRequests, [
    {
      host_ids: ["quiet-host", "busy-host"],
      artifact: "project-host",
      version: "ph-v2",
      components: ["project-host"],
      base_url: "https://software.example.test/software",
      canary_host_id: "quiet-host",
      max_concurrent: 2,
      canary_stabilize_seconds: 30,
      stabilize_seconds: 10,
      promote_global: true,
      reason: undefined,
      latency_gate: "enforce",
    },
  ]);
  assert.equal(capture.data.status, "succeeded");
  assert.equal(capture.data.op_id, "fleet-op-1");
  assert.deepEqual(capture.data.excluded_pinned_hosts, [
    { host_id: "pinned-host", name: "pinned-host" },
  ]);
});

test("host deploy rollout-fleet passes an advisory latency gate and rejects others", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const now = new Date().toISOString();
  const deps = makeDeps(capture, {
    listHosts: async () => [
      {
        id: "quiet-host",
        name: "quiet-host",
        status: "running",
        bay_id: "bay-1",
        last_seen: now,
      },
    ],
  });
  const run = async (gate: string) => {
    const program = new Command();
    program.exitOverride();
    registerHostCommand(program, deps);
    await program.parseAsync([
      "node",
      "test",
      "host",
      "deploy",
      "rollout-fleet",
      "--all-online",
      "--desired-version",
      "ph-v2",
      "--latency-gate",
      gate,
    ]);
  };
  await run("advisory");
  assert.equal(capture.fleetRolloutRequests?.[0]?.latency_gate, "advisory");
  await assert.rejects(run("off"), /latency-gate/);
  assert.equal(capture.fleetRolloutRequests?.length, 1);
});

test("host upgrade --wait emits progress on stderr in json output mode", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const program = new Command();
  registerHostCommand(
    program,
    makeDeps(capture, {
      waitForLro: async (_ctx, op_id, opts) => {
        await opts?.onUpdate?.({
          op_id,
          status: "running",
          progress_summary: {
            phase: "waiting",
            message: "running upgrade",
            progress: 75,
          },
          error: null,
        });
        return {
          op_id,
          status: "succeeded",
          timedOut: false,
          error: undefined,
        };
      },
    }),
  );

  const stderr = await withStderrCapture(async () => {
    await program.parseAsync([
      "node",
      "test",
      "host",
      "upgrade",
      "host-1",
      "--wait",
    ]);
  });

  assert.match(stderr, /host host-host-1/);
  assert.match(stderr, /op=op-host-1/);
  assert.match(stderr, /status=running/);
  assert.match(stderr, /message="running upgrade"/);
  assert.equal(capture.data.status, "succeeded");
});

test("host metrics returns current metrics and history", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const deps = makeDeps(capture, {
    resolveHost: async () => ({
      id: "host-1",
      name: "host-1",
      status: "running",
      last_seen: new Date().toISOString(),
      metrics: {
        current: {
          cpu_percent: 55,
        },
      },
    }),
  });
  const program = new Command();
  registerHostCommand(program, deps);

  await program.parseAsync([
    "node",
    "test",
    "host",
    "metrics",
    "host-1",
    "--window",
    "24h",
    "--points",
    "120",
  ]);

  assert.equal(capture.data.host_id, "host-1");
  assert.equal(capture.data.current.cpu_percent, 55);
  assert.equal(capture.data.history.window_minutes, 24 * 60);
  assert.equal(capture.data.derived.metadata.level, "warning");
});

test("host metrics allows requesting one history point", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const deps = makeDeps(capture, {
    resolveHost: async () => ({
      id: "host-1",
      name: "host-1",
      status: "running",
      last_seen: new Date().toISOString(),
    }),
  });
  const program = new Command();
  registerHostCommand(program, deps);

  await program.parseAsync([
    "node",
    "test",
    "host",
    "metrics",
    "host-1",
    "--points",
    "1",
  ]);

  assert.equal(capture.hostMetricsHistoryRequests?.[0]?.max_points, 1);
});

test("host where returns the bay for the resolved host", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  let hostBayRequest:
    | {
        host_id: string;
        include_deleted?: boolean;
      }
    | undefined;
  const deps = makeDeps(capture, {
    resolveHost: async () => ({
      id: "44444444-4444-4444-4444-444444444444",
      name: "host-1",
      status: "running",
      last_seen: new Date().toISOString(),
    }),
    withContext: async (_command, _label, fn) => {
      const ctx = {
        apiBaseUrl: "https://lite2.cocalc.ai",
        timeoutMs: 600_000,
        pollMs: 1,
        globals: { json: true, output: "json" },
        hub: {
          system: {
            getHostBay: async ({ host_id, include_deleted }) => {
              hostBayRequest = { host_id, include_deleted };
              return {
                host_id,
                bay_id: "bay-0",
                name: "host-1",
                source: "single-bay-default",
              };
            },
          },
          hosts: {
            upgradeHostSoftware: async ({ id }) => {
              capture.upgrades.push(id);
              return { op_id: `op-${id}` };
            },
            reconcileHostSoftware: async ({
              id,
              force_bootstrap,
              bootstrap_scope,
            }) => {
              capture.reconciles.push(id);
              capture.reconcileRequests ??= [];
              capture.reconcileRequests.push({
                id,
                force_bootstrap,
                ...(bootstrap_scope ? { bootstrap_scope } : {}),
              });
              return { op_id: `reconcile-${id}` };
            },
            getHostMetricsHistory: async (opts) => ({
              window_minutes: opts?.window_minutes ?? 60,
              point_count: 0,
              points: [],
              derived: {
                window_minutes: opts?.window_minutes ?? 60,
                disk: { level: "healthy" },
                metadata: {
                  level: "warning",
                  reason: "metadata usage is high",
                },
                alerts: [],
                admission_allowed: true,
                auto_grow_recommended: false,
              },
            }),
          },
        },
      };
      capture.data = await fn(ctx);
    },
  });
  const program = new Command();
  registerHostCommand(program, deps);

  await program.parseAsync(["node", "test", "host", "where", "host-1"]);

  assert.equal(capture.data.host_id, "44444444-4444-4444-4444-444444444444");
  assert.equal(capture.data.bay_id, "bay-0");
  assert.deepEqual(hostBayRequest, {
    host_id: "44444444-4444-4444-4444-444444444444",
    include_deleted: true,
  });
});

test("host get can return a deleted host via the admin list surface", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const deps = makeDeps(capture, {
    listHosts: async (_ctx, opts) => {
      assert.equal(opts?.include_deleted, true);
      assert.equal(opts?.admin_view, true);
      return [
        {
          id: "55555555-5555-4555-8555-555555555555",
          name: "deleted-host",
          status: "deprovisioned",
          bay_id: "bay-0",
          region: "us-west3",
        },
      ];
    },
    resolveHost: async () => {
      throw new Error("resolveHost should not be called");
    },
  });
  const program = new Command();
  registerHostCommand(program, deps);

  await program.parseAsync([
    "node",
    "test",
    "host",
    "get",
    "55555555-5555-4555-8555-555555555555",
  ]);

  assert.equal(capture.data.host_id, "55555555-5555-4555-8555-555555555555");
  assert.equal(capture.data.name, "deleted-host");
  assert.equal(capture.data.status, "deprovisioned");
  assert.equal(capture.data.bay_id, "bay-0");
});

test("host get route health uses the lightweight admin list surface", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const deps = makeDeps(capture, {
    listHosts: async (_ctx, opts) => {
      assert.equal(opts?.include_deleted, true);
      assert.equal(opts?.admin_view, true);
      assert.equal(opts?.route_health, true);
      return [
        {
          id: "55555555-5555-4555-8555-555555555555",
          name: "route-canary",
          status: "running",
          bay_id: "bay-0",
          region: "us-west3",
        },
      ];
    },
    resolveHost: async () => {
      throw new Error("resolveHost should not be called");
    },
  });
  const program = new Command();
  registerHostCommand(program, deps);

  await program.parseAsync([
    "node",
    "test",
    "host",
    "get",
    "--route-health",
    "55555555-5555-4555-8555-555555555555",
  ]);

  assert.equal(capture.data.name, "route-canary");
  assert.deepEqual(capture.runtimeDeploymentStatusRequests, [
    "55555555-5555-4555-8555-555555555555",
  ]);
});

test("host get includes runtime summary in json output", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const deps = makeDeps(capture, {
    resolveHost: async (_ctx, host) => ({
      id: host,
      name: `host-${host}`,
      status: "running",
      bay_id: "bay-0",
      region: "us-west3",
      pricing_model: "spot",
      funding_mode: "site-funded",
      last_seen: "2026-05-01T18:38:02.717Z",
      machine: {
        cloud: "gcp",
        zone: "us-west3-b",
        machine_type: "t2d-standard-16",
        disk_gb: 200,
        disk_type: "balanced",
        storage_mode: "persistent",
      },
      bootstrap_lifecycle: {
        summary_status: "in_sync",
        summary_message: "desired and installed software are aligned",
        drift_count: 0,
        items: [],
        last_reconcile_result: "success",
        last_reconcile_finished_at: "2026-05-01T18:39:46Z",
      },
    }),
  });
  const program = new Command();
  registerHostCommand(program, deps);

  await program.parseAsync(["node", "test", "host", "get", "host-1"]);

  assert.deepEqual(capture.runtimeDeploymentStatusRequests, ["host-1"]);
  assert.equal(capture.data.host_id, "host-1");
  assert.equal(capture.data.funding_mode, "site-funded");
  assert.equal(capture.data.runtime_status.targets.length, 2);
  assert.equal(
    capture.data.runtime_status.targets[0].target,
    "artifact:project-host",
  );
  assert.equal(
    capture.data.runtime_status.targets[0].installed_version,
    "bundle-v1",
  );
  assert.equal(capture.data.runtime_status.targets[0].executor, "host-upgrade");
  assert.equal(
    capture.data.runtime_status.targets[1].target,
    "component:acp-worker",
  );
  assert.equal(
    capture.data.runtime_status.targets[1].repair_path,
    "drain then replace",
  );
  assert.equal(
    capture.data.runtime_status.repair_state.bootstrap_last_reconcile_result,
    "success",
  );
  assert.equal(
    capture.data.runtime_status.repair_state
      .project_host_last_known_good_version,
    "bundle-v1",
  );
  assert.match(
    capture.data.runtime_status.repair_state
      .project_host_last_automatic_rollback,
    /bundle-v2 -> bundle-v1/,
  );
});

test("host get emits runtime operator summary in human output", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const deps = makeDeps(
    capture,
    {
      resolveHost: async (_ctx, host) => ({
        id: host,
        name: `host-${host}`,
        status: "running",
        bay_id: "bay-0",
        region: "us-west3",
        pricing_model: "spot",
        size: "t2d-standard-16",
        last_seen: "2026-05-01T18:38:02.717Z",
        machine: {
          cloud: "gcp",
          zone: "us-west3-b",
          machine_type: "t2d-standard-16",
          disk_gb: 200,
          disk_type: "balanced",
          storage_mode: "persistent",
        },
        bootstrap_lifecycle: {
          summary_status: "in_sync",
          summary_message: "desired and installed software are aligned",
          drift_count: 0,
          items: [],
          last_reconcile_result: "success",
          last_reconcile_finished_at: "2026-05-01T18:39:46Z",
        },
      }),
    },
    { json: false, output: "table" },
  );
  const program = new Command();
  registerHostCommand(program, deps);

  const output = await withConsoleCapture(async () => {
    await program.parseAsync(["node", "test", "host", "get", "host-1"]);
  });

  assert.deepEqual(capture.runtimeDeploymentStatusRequests, ["host-1"]);
  assert.match(output, /Host ID: host-1/);
  assert.match(output, /Runtime Targets/);
  assert.match(output, /artifact:pro/);
  assert.match(output, /component:ac/);
  assert.match(output, /host-upgrade/);
  assert.match(output, /runtime-reco/);
  assert.match(output, /Repair State/);
  assert.match(output, /bootstrap_last_reconcile_result/);
  assert.match(output, /project_host_last_automatic_rollback/);
});

test("host get renders unauthorized runtime status as unavailable in human output", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentStatusError: new Error(
      "not authorized - callHub: subject='hub.account.user'",
    ),
    runtimeDeploymentSetRequests: [],
  };
  const deps = makeDeps(
    capture,
    {
      resolveHost: async (_ctx, host) => ({
        id: host,
        name: `host-${host}`,
        status: "running",
        bay_id: "bay-0",
        region: "us-west3",
        pricing_model: "spot",
        size: "t2d-standard-16",
        last_seen: "2026-05-01T18:38:02.717Z",
        bootstrap_lifecycle: {
          summary_status: "in_sync",
          summary_message: "desired and installed software are aligned",
          drift_count: 0,
          items: [],
          last_reconcile_result: "success",
          last_reconcile_finished_at: "2026-05-01T18:39:46Z",
        },
      }),
    },
    { json: false, output: "table" },
  );
  const program = new Command();
  registerHostCommand(program, deps);

  const output = await withConsoleCapture(async () => {
    await program.parseAsync(["node", "test", "host", "get", "host-1"]);
  });

  assert.deepEqual(capture.runtimeDeploymentStatusRequests, ["host-1"]);
  assert.match(output, /Host ID: host-1/);
  assert.match(output, /Repair State/);
  assert.match(output, /Runtime details: unavailable for this account\./);
  assert.doesNotMatch(output, /Runtime Status Error/);
  assert.doesNotMatch(output, /not authorized/);
});

test("host ssh-trust forwards the resolved host", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const deps = makeDeps(capture);
  const program = new Command();
  registerHostCommand(program, deps);

  await program.parseAsync(["node", "test", "host", "ssh-trust", "host-1"]);

  assert.deepEqual(capture.sshTrustRequests, [{ id: "host-1" }]);
  assert.equal(capture.data.host_id, "host-1");
  assert.equal(capture.data.bay_id, "bay-0");
  assert.equal(capture.data.cloud_provider_succeeded, true);
});

test("host ssh passes profile network and explicit override and prints resolution", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const modes: string[] = [];
  const deps = makeDeps(
    capture,
    {
      resolveHostSshEndpoint: async (
        _ctx: any,
        _host: string,
        network: string,
      ) => {
        modes.push(network);
        return {
          host: { id: "host-1" },
          ssh_host: "host.internal",
          ssh_port: 22,
          ssh_user: "ubuntu",
          network: "private",
          requested_network: network,
          resolved_ip: "10.0.0.2",
          selection_reason: "test",
        };
      },
    },
    { json: true, hostSshNetwork: "private" },
  );
  const program = new Command();
  registerHostCommand(program, deps);
  await program.parseAsync([
    "node",
    "test",
    "host",
    "ssh",
    "host-1",
    "--print",
  ]);
  assert.equal(capture.data.resolved_ip, "10.0.0.2");
  assert.equal(capture.data.network, "private");
  await program.parseAsync([
    "node",
    "test",
    "host",
    "ssh",
    "host-1",
    "--network",
    "public",
    "--print",
  ]);
  assert.deepEqual(modes, ["private", "public"]);
  assert.deepEqual(capture.hostSshKeyInstallRequests, []);
});

test("host ssh --install-key uses the resolved ssh user", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const deps = makeDeps(capture, {
    ensureSyncKeyPair: async () => ({
      public_key: "ssh-ed25519 AAAATEST local@test",
      public_key_path: "/home/test/.ssh/id_ed25519.pub",
    }),
    resolveHostSshEndpoint: async () => ({
      host: { id: "host-1", name: "host-1" },
      ssh_host: "34.1.2.3",
      ssh_port: 22,
      ssh_server: "34.1.2.3:22",
      ssh_user: "cocalc-admin",
    }),
  });
  const program = new Command();
  registerHostCommand(program, deps);

  await program.parseAsync([
    "node",
    "test",
    "host",
    "ssh",
    "--install-key",
    "--print",
    "host-1",
  ]);

  assert.equal(capture.data.host_id, "host-1");
  assert.equal(capture.data.ssh_target, "cocalc-admin@34.1.2.3");
  assert.equal(capture.data.command, 'ssh "-p" "22" "cocalc-admin@34.1.2.3"');
  assert.equal(capture.data.key_installed, true);
  assert.equal(
    capture.hostSshKeyInstallRequests?.[0]?.public_key,
    "ssh-ed25519 AAAATEST local@test",
  );
  assert.equal(capture.hostSshKeyInstallRequests?.[0]?.user, "cocalc-admin");
});

test("host rehome refuses to run without --yes", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const deps = makeDeps(capture);
  const program = new Command();
  registerHostCommand(program, deps);

  await assert.rejects(
    program.parseAsync([
      "node",
      "test",
      "host",
      "rehome",
      "host-1",
      "--bay",
      "bay-1",
    ]),
    /without --yes/,
  );
  assert.deepEqual(capture.rehomeRequests, []);
});

test("host rehome forwards destination bay and metadata", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const deps = makeDeps(capture);
  const program = new Command();
  registerHostCommand(program, deps);

  await program.parseAsync([
    "node",
    "test",
    "host",
    "rehome",
    "host-1",
    "--bay",
    "bay-1",
    "--reason",
    "drain old bay",
    "--campaign",
    "maint-2026-04",
    "--yes",
    "--unsafe-rehome",
  ]);

  assert.deepEqual(capture.rehomeRequests, [
    {
      id: "host-1",
      dest_bay_id: "bay-1",
      reason: "drain old bay",
      campaign_id: "maint-2026-04",
    },
  ]);
  assert.equal(capture.data.host_id, "host-1");
  assert.equal(capture.data.owning_bay_id, "bay-1");
});

test("host rehome refuses to run with --yes but without --unsafe-rehome", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const deps = makeDeps(capture);
  const program = new Command();
  registerHostCommand(program, deps);

  await assert.rejects(
    program.parseAsync([
      "node",
      "test",
      "host",
      "rehome",
      "host-1",
      "--bay",
      "bay-1",
      "--yes",
    ]),
    /--unsafe-rehome/,
  );
  assert.deepEqual(capture.rehomeRequests, []);
});

test("host bootstrap-status returns lifecycle drift data", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const deps = makeDeps(capture, {
    resolveHost: async () => ({
      id: "host-1",
      name: "host-1",
      status: "running",
      bootstrap: {
        status: "done",
        message: "Host software reconciled",
      },
      bootstrap_lifecycle: {
        summary_status: "drifted",
        summary_message: "2 drift items detected",
        drift_count: 2,
        items: [
          {
            key: "project_bundle",
            label: "Project bundle",
            desired: "20260330T010000Z",
            installed: "20260329T230000Z",
            status: "drift",
          },
        ],
      },
    }),
  });
  const program = new Command();
  registerHostCommand(program, deps);

  await program.parseAsync([
    "node",
    "test",
    "host",
    "bootstrap-status",
    "host-1",
  ]);

  assert.equal(capture.data.host_id, "host-1");
  assert.equal(capture.data.bootstrap_lifecycle.summary_status, "drifted");
  assert.equal(capture.data.bootstrap_lifecycle.drift_count, 2);
});

test("host rootfs returns cached rootfs image data", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const program = new Command();
  registerHostCommand(program, makeDeps(capture));

  await program.parseAsync(["node", "test", "host", "rootfs", "host-1"]);

  assert.deepEqual(capture.hostRootfsImageRequests, ["host-1"]);
  assert.equal(capture.data.host_id, "host-1");
  assert.equal(capture.data.summary.total, 2);
  assert.equal(capture.data.summary.total_size_bytes, 3.5 * 1024 * 1024 * 1024);
  assert.equal(capture.data.summary.total_project_references, 2);
  assert.equal(capture.data.summary.total_running_references, 1);
  assert.equal(capture.data.summary.gc_eligible, 1);
  assert.equal(capture.data.rows[0].image, "cocalc.local/rootfs/example");
});

test("host projects lists assigned projects", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const program = new Command();
  registerHostCommand(program, makeDeps(capture));

  await program.parseAsync([
    "node",
    "test",
    "host",
    "projects",
    "host-1",
    "--limit",
    "25",
    "--cursor",
    "cursor-0",
    "--risk-only",
  ]);

  assert.deepEqual(capture.hostProjectsRequests, [
    {
      id: "host-1",
      limit: 25,
      cursor: "cursor-0",
      risk_only: true,
      state_filter: "running",
      project_state: undefined,
    },
  ]);
  assert.equal(capture.data.host_id, "host-1");
  assert.equal(capture.data.name, "host-host-1");
  assert.equal(capture.data.rows.length, 1);
  assert.equal(capture.data.rows[0].project_id, "proj-1");
  assert.equal(capture.data.summary.total, 1);
  assert.equal(capture.data.next_cursor, "cursor-1");
});

test("host projects-count totals summaries from running hosts", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const program = new Command();
  registerHostCommand(
    program,
    makeDeps(capture, {
      listHosts: async () => [
        {
          id: "host-1",
          name: "alpha",
          status: "running",
          funding_mode: "site",
        },
        {
          id: "host-2",
          name: "beta",
          status: "active",
          funding_mode: "account",
        },
        {
          id: "host-3",
          name: "offline",
          status: "off",
          funding_mode: "site",
        },
      ],
    }),
  );

  await program.parseAsync([
    "node",
    "test",
    "host",
    "projects-count",
    "--parallel",
    "2",
  ]);

  assert.deepEqual(capture.hostProjectsRequests, [
    {
      id: "host-1",
      limit: 1,
      cursor: undefined,
      risk_only: undefined,
      state_filter: "running",
      project_state: undefined,
    },
    {
      id: "host-2",
      limit: 1,
      cursor: undefined,
      risk_only: undefined,
      state_filter: "running",
      project_state: undefined,
    },
  ]);
  assert.equal(capture.data.running_projects, 2);
  assert.equal(capture.data.running_hosts, 2);
  assert.deepEqual(
    capture.data.hosts.map((host) => host.host_id),
    ["host-1", "host-2"],
  );
});

test("host projects-count renders a human-readable total", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const program = new Command();
  registerHostCommand(
    program,
    makeDeps(
      capture,
      {
        listHosts: async () => [
          {
            id: "host-1",
            name: "alpha",
            status: "running",
            funding_mode: "site",
          },
        ],
      },
      { json: false, output: "table" },
    ),
  );

  const output = await withConsoleCapture(async () => {
    await program.parseAsync([
      "node",
      "test",
      "host",
      "projects-count",
      "--by-host",
    ]);
  });

  assert.match(output, /Running projects: 1/);
  assert.match(output, /Running hosts: 1/);
  assert.match(output, /Hosts/);
  assert.match(output, /alpha/);
});

test("host persistence summarizes memory, streams, and WAL across running hosts", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const program = new Command();
  registerHostCommand(
    program,
    makeDeps(capture, {
      listHosts: async () => [
        {
          id: "host-1",
          name: "alpha",
          status: "running",
          metrics: {
            current: {
              conat_persist: {
                collected_at: "2026-07-27T20:00:00.000Z",
                available: true,
                ready: true,
                rss_bytes: 400,
                heap_used_bytes: 200,
                open_streams: 30,
                maintenance_present_file_bytes: 1_000,
                maintenance_present_wal_bytes: 100,
              },
            },
          },
        },
        {
          id: "host-2",
          name: "beta",
          status: "active",
          metrics: {
            current: {
              conat_persist: {
                collected_at: "2026-07-27T20:00:00.000Z",
                available: true,
                ready: true,
                rss_bytes: 800,
                heap_used_bytes: 300,
                open_streams: 50,
                maintenance_present_file_bytes: 2_000,
                maintenance_present_wal_bytes: 200,
              },
            },
          },
        },
        {
          id: "host-offline",
          name: "offline",
          status: "off",
        },
      ],
    }),
  );

  await program.parseAsync(["node", "test", "host", "persistence"]);

  assert.deepEqual(capture.data.summary, {
    hosts: 2,
    reporting: 2,
    unavailable: 0,
    total_rss_bytes: 1_200,
    total_open_streams: 80,
    total_file_bytes: 3_000,
    total_wal_bytes: 300,
    max_rss_bytes: 800,
    max_open_streams: 50,
  });
  assert.deepEqual(
    capture.data.hosts.map((host) => host.host_id),
    ["host-2", "host-1"],
  );
});

test("host persistence uses the latest sampled diagnostics", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const program = new Command();
  registerHostCommand(
    program,
    makeDeps(capture, {
      listHosts: async () => [
        {
          id: "host-1",
          name: "alpha",
          status: "running",
          metrics: {
            current: {
              collected_at: "2026-07-29T16:00:00.000Z",
            },
            history: {
              points: [
                {
                  collected_at: "2026-07-29T16:01:00.000Z",
                  conat_persist: {
                    available: true,
                    ready: true,
                    rss_bytes: 800,
                    open_streams: 50,
                  },
                },
              ],
            },
          },
        },
      ],
    }),
  );

  await program.parseAsync(["node", "test", "host", "persistence"]);

  assert.equal(capture.data.summary.reporting, 1);
  assert.equal(capture.data.summary.total_rss_bytes, 800);
  assert.equal(capture.data.summary.total_open_streams, 50);
  assert.equal(capture.data.hosts[0].collected_at, "2026-07-29T16:01:00.000Z");
});

test("host projects renders human-readable summary and rows", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const program = new Command();
  registerHostCommand(
    program,
    makeDeps(capture, {}, { json: false, output: "table" }),
  );

  const output = await withConsoleCapture(async () => {
    await program.parseAsync(["node", "test", "host", "projects", "host-1"]);
  });

  assert.deepEqual(capture.hostProjectsRequests, [
    {
      id: "host-1",
      limit: 50,
      cursor: undefined,
      risk_only: false,
      state_filter: "running",
      project_state: undefined,
    },
  ]);
  assert.match(output, /Host ID: host-1/);
  assert.match(output, /Summary/);
  assert.match(output, /Projects/);
  assert.match(output, /state_filter/);
  assert.match(output, /running/);
  assert.match(output, /proj-1/);
  assert.match(output, /needs_backup/);
});

test("host projects supports --all and explicit --state", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const program = new Command();
  registerHostCommand(program, makeDeps(capture));

  await program.parseAsync([
    "node",
    "test",
    "host",
    "projects",
    "host-1",
    "--all",
  ]);

  await program.parseAsync([
    "node",
    "test",
    "host",
    "projects",
    "host-1",
    "--state",
    "deprovisioned",
  ]);

  assert.deepEqual(capture.hostProjectsRequests, [
    {
      id: "host-1",
      limit: 50,
      cursor: undefined,
      risk_only: false,
      state_filter: "all",
      project_state: undefined,
    },
    {
      id: "host-1",
      limit: 50,
      cursor: undefined,
      risk_only: false,
      state_filter: "unprovisioned",
      project_state: undefined,
    },
  ]);
});

test("host projects supports exact raw status filtering", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const program = new Command();
  registerHostCommand(program, makeDeps(capture));

  await program.parseAsync([
    "node",
    "test",
    "host",
    "projects",
    "host-1",
    "--status",
    "opened",
  ]);

  assert.deepEqual(capture.hostProjectsRequests, [
    {
      id: "host-1",
      limit: 50,
      cursor: undefined,
      risk_only: false,
      state_filter: "all",
      project_state: "opened",
    },
  ]);
  assert.equal(capture.data.state_filter, "all");
  assert.equal(capture.data.project_state, "opened");
});

test("host projects-stop queues a host-scoped stop action", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const program = new Command();
  registerHostCommand(program, makeDeps(capture));

  await program.parseAsync([
    "node",
    "test",
    "host",
    "projects-stop",
    "host-1",
    "--status",
    "opened",
    "--parallel",
    "2",
    "--free-only",
    "--wait",
  ]);

  assert.deepEqual(capture.hostProjectStops, [
    {
      id: "host-1",
      state_filter: "all",
      project_state: "opened",
      free_only: true,
      parallel: 2,
    },
  ]);
  assert.equal(capture.data.host_id, "host-1");
  assert.equal(capture.data.action, "stop");
  assert.equal(capture.data.status, "succeeded");
  assert.equal(capture.data.total, 2);
});

test("host projects-restart queues a host-scoped restart action", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const program = new Command();
  registerHostCommand(program, makeDeps(capture));

  await program.parseAsync([
    "node",
    "test",
    "host",
    "projects-restart",
    "host-1",
    "--state",
    "running",
  ]);

  assert.deepEqual(capture.hostProjectRestarts, [
    {
      id: "host-1",
      state_filter: "running",
      project_state: undefined,
      parallel: undefined,
    },
  ]);
  assert.equal(capture.data.host_id, "host-1");
  assert.equal(capture.data.action, "restart");
  assert.equal(capture.data.status, "queued");
});

test("host projects-backup queues and waits for a host-scoped backup action", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const program = new Command();
  registerHostCommand(program, makeDeps(capture));

  await program.parseAsync([
    "node",
    "test",
    "host",
    "projects-backup",
    "host-1",
    "--parallel",
    "4",
    "--wait",
  ]);

  assert.deepEqual(capture.hostProjectBackups, [
    {
      id: "host-1",
      parallel: 4,
    },
  ]);
  assert.equal(capture.data.host_id, "host-1");
  assert.equal(capture.data.status, "succeeded");
  assert.equal(capture.data.total, 3);
  assert.equal(capture.data.succeeded, 2);
  assert.equal(capture.data.skipped, 1);
});

test("host projects-stop rejects non-actionable coarse state filters", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const program = new Command();
  registerHostCommand(program, makeDeps(capture));

  await assert.rejects(
    program.parseAsync([
      "node",
      "test",
      "host",
      "projects-stop",
      "host-1",
      "--state",
      "stopped",
    ]),
    /expected running or all/,
  );
});

test("host reconcile queues and waits for completion", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const program = new Command();
  registerHostCommand(program, makeDeps(capture));

  await program.parseAsync([
    "node",
    "test",
    "host",
    "reconcile",
    "host-1",
    "--wait",
  ]);

  assert.equal(capture.data.host_id, "host-1");
  assert.equal(capture.data.op_id, "reconcile-host-1");
  assert.equal(capture.data.status, "succeeded");
  assert.deepEqual(capture.reconciles, ["host-1"]);
});

test("host reconcile forwards forced bootstrap requests", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const program = new Command();
  registerHostCommand(program, makeDeps(capture));

  await program.parseAsync([
    "node",
    "test",
    "host",
    "reconcile",
    "host-1",
    "--force-bootstrap",
  ]);

  assert.deepEqual(capture.reconcileRequests, [
    { id: "host-1", force_bootstrap: true },
  ]);
});

test("host reconcile forwards non-disruptive helper bootstrap scope", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const program = new Command();
  registerHostCommand(program, makeDeps(capture));

  await program.parseAsync([
    "node",
    "test",
    "host",
    "reconcile",
    "host-1",
    "--force-bootstrap",
    "--bootstrap-scope",
    "helpers",
  ]);

  assert.deepEqual(capture.reconcileRequests, [
    {
      id: "host-1",
      force_bootstrap: true,
      bootstrap_scope: "helpers",
    },
  ]);
});

test("host reconcile forwards environment-only bootstrap scope", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const program = new Command();
  registerHostCommand(program, makeDeps(capture));

  await program.parseAsync([
    "node",
    "test",
    "host",
    "reconcile",
    "host-1",
    "--force-bootstrap",
    "--bootstrap-scope",
    "environment",
  ]);

  assert.deepEqual(capture.reconcileRequests, [
    {
      id: "host-1",
      force_bootstrap: true,
      bootstrap_scope: "environment",
    },
  ]);
});

test("host reconcile --all-online targets only online running hosts", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const deps = makeDeps(capture, {
    listHosts: async () => [
      {
        id: "online-1",
        name: "online-1",
        status: "running",
        last_seen: new Date().toISOString(),
      },
      {
        id: "stale-1",
        name: "stale-1",
        status: "running",
        last_seen: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
      },
      {
        id: "off-1",
        name: "off-1",
        status: "off",
        last_seen: new Date().toISOString(),
      },
    ],
  });
  const program = new Command();
  registerHostCommand(program, deps);

  await program.parseAsync([
    "node",
    "test",
    "host",
    "reconcile",
    "--all-online",
  ]);

  assert.deepEqual(capture.reconciles, ["online-1"]);
  assert.equal(capture.data.status, "queued");
  assert.equal(capture.data.host_id, "online-1");
  assert.equal(capture.data.op_id, "reconcile-online-1");
});

test("host reconcile --all-online --wait returns all successful hosts", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const deps = makeDeps(capture, {
    listHosts: async () => [
      {
        id: "online-1",
        name: "online-1",
        status: "running",
        last_seen: new Date().toISOString(),
      },
      {
        id: "online-2",
        name: "online-2",
        status: "active",
        last_seen: new Date().toISOString(),
      },
    ],
  });
  const program = new Command();
  registerHostCommand(program, deps);

  await program.parseAsync([
    "node",
    "test",
    "host",
    "reconcile",
    "--all-online",
    "--wait",
  ]);

  assert.deepEqual(capture.reconciles, ["online-1", "online-2"]);
  assert.equal(capture.data.status, "succeeded");
  assert.equal(capture.data.count, 2);
  assert.equal(capture.data.hosts.length, 2);
});

test("host deploy reconcile --all-online reconciles selected runtime components", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const deps = makeDeps(capture, {
    listHosts: async () => [
      {
        id: "online-1",
        name: "online-1",
        status: "running",
        last_seen: new Date().toISOString(),
      },
      {
        id: "online-2",
        name: "online-2",
        status: "active",
        last_seen: new Date().toISOString(),
      },
      {
        id: "stale-1",
        name: "stale-1",
        status: "running",
        last_seen: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
      },
    ],
  });
  const program = new Command();
  registerHostCommand(program, deps);

  await program.parseAsync([
    "node",
    "test",
    "host",
    "deploy",
    "reconcile",
    "--all-online",
    "--component",
    "conat-router",
    "--reason",
    "software-deploy-host-conat-router",
    "--wait",
  ]);

  assert.deepEqual(capture.runtimeDeploymentReconciles, [
    {
      id: "online-1",
      components: ["conat-router"],
      reason: "software-deploy-host-conat-router",
    },
    {
      id: "online-2",
      components: ["conat-router"],
      reason: "software-deploy-host-conat-router",
    },
  ]);
  assert.equal(capture.data.status, "succeeded");
  assert.equal(capture.data.count, 2);
});

test("host rollout queues managed component rollout and waits for completion", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const program = new Command();
  registerHostCommand(program, makeDeps(capture));

  await program.parseAsync([
    "node",
    "test",
    "host",
    "rollout",
    "host-1",
    "--component",
    "acp-worker,project-host",
    "--reason",
    "bundle-upgrade",
    "--wait",
  ]);

  assert.deepEqual(capture.rollouts, [
    {
      id: "host-1",
      components: ["acp-worker", "project-host"],
      desired_version: undefined,
      record_runtime_deployments: true,
      reason: "bundle-upgrade",
    },
  ]);
  assert.equal(capture.data.host_id, "host-1");
  assert.equal(capture.data.op_id, "rollout-host-1");
  assert.equal(capture.data.status, "succeeded");
  assert.deepEqual(capture.data.components, ["acp-worker", "project-host"]);
  // a successful --wait touching acp-worker reports the worker state
  assert.deepEqual(capture.runtimeDeploymentStatusRequests, ["host-1"]);
  assert.equal(capture.data.acp_worker.done, true);
  assert.equal(capture.data.acp_worker_rollout, "done: bundle-v1 is running");
});

test("host deploy restart reuses managed component rollout without changing desired state", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const program = new Command();
  registerHostCommand(program, makeDeps(capture));

  await program.parseAsync([
    "node",
    "test",
    "host",
    "deploy",
    "restart",
    "host-1",
    "--component",
    "conat-persist",
    "--wait",
  ]);

  assert.deepEqual(capture.rollouts, [
    {
      id: "host-1",
      components: ["conat-persist"],
      desired_version: "bundle-v1",
      record_runtime_deployments: false,
      reason: undefined,
    },
  ]);
  assert.equal(capture.data.host_id, "host-1");
  assert.equal(capture.data.op_id, "rollout-host-1");
  assert.equal(capture.data.status, "succeeded");
  assert.deepEqual(capture.data.components, ["conat-persist"]);
  assert.deepEqual(capture.runtimeDeploymentSetRequests, []);
  assert.deepEqual(capture.runtimeDeploymentStatusRequests, ["host-1"]);
});

test("host deploy status shows configured and effective desired state", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const program = new Command();
  registerHostCommand(program, makeDeps(capture));

  await program.parseAsync([
    "node",
    "test",
    "host",
    "deploy",
    "status",
    "host-1",
  ]);

  assert.deepEqual(capture.runtimeDeploymentStatusRequests, ["host-1"]);
  assert.equal(capture.data.host_id, "host-1");
  assert.equal(capture.data.name, "host-host-1");
  assert.equal(capture.data.configured.length, 2);
  assert.equal(capture.data.effective.length, 2);
  assert.equal(capture.data.effective[0].target, "project-host");
  assert.equal(capture.data.effective[1].target, "acp-worker");
  assert.equal(capture.data.observed_artifacts.length, 1);
  assert.equal(capture.data.observed_components.length, 1);
  assert.equal(
    capture.data.observed_host_agent.project_host.last_known_good_version,
    "bundle-v1",
  );
  assert.equal(capture.data.observed_targets.length, 2);
  assert.equal(capture.data.rollback_targets.length, 2);
  assert.equal(
    capture.data.observed_targets[0].observed_version_state,
    "aligned",
  );
  assert.equal(capture.data.observed_targets[0].current_version, "bundle-v1");
  assert.equal(capture.data.rollback_targets[0].target, "project-host");
  assert.equal(capture.data.rollback_targets[0].previous_version, "bundle-v0");
  assert.equal(capture.data.acp_worker.done, true);
  assert.equal(capture.data.acp_worker.state, "ok");
});

test("acpWorkerVersionsFromDeployStatus treats draining workers as done", () => {
  const status = (running_versions: string[]) => ({
    observed_targets: [
      {
        target_type: "component",
        target: "acp-worker",
        desired_version: "bundle-v2",
        observed_version_state: running_versions.length > 1 ? "mixed" : "",
        running_versions,
      },
    ],
  });
  const draining = acpWorkerVersionsFromDeployStatus(
    status(["bundle-v2", "bundle-v1", "bundle-v0"]),
  );
  assert.equal(draining?.done, true);
  assert.equal(draining?.state, "draining");
  assert.deepEqual(draining?.other_versions, ["bundle-v1", "bundle-v0"]);
  assert.match(
    draining?.summary ?? "",
    /^done: bundle-v2 is running; draining or other: bundle-v1, bundle-v0 \(by design/,
  );
  const restartNow = acpWorkerVersionsFromDeployStatus({
    observed_targets: [
      {
        ...status(["bundle-v2", "bundle-v1"]).observed_targets[0],
        rollout_policy: "restart_now",
      },
    ],
  });
  assert.equal(restartNow?.done, false);
  assert.equal(restartNow?.state, "mixed");
  const missing = acpWorkerVersionsFromDeployStatus(status(["bundle-v1"]));
  assert.equal(missing?.done, false);
  assert.equal(missing?.state, "missing");
  assert.equal(acpWorkerVersionsFromDeployStatus({}), undefined);
});

test("host deploy status renders flattened human-readable sections", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const program = new Command();
  registerHostCommand(
    program,
    makeDeps(capture, {}, { json: false, output: "table" }),
  );

  const output = await withConsoleCapture(async () => {
    await program.parseAsync([
      "node",
      "test",
      "host",
      "deploy",
      "status",
      "host-1",
    ]);
  });

  assert.deepEqual(capture.runtimeDeploymentStatusRequests, ["host-1"]);
  assert.match(output, /Host ID: host-1/);
  assert.match(output, /Observed Artifacts/);
  assert.match(output, /referenced_versions/);
  assert.match(output, /bundle-v1 x2/);
  assert.match(output, /Component: acp-worker/);
  assert.match(output, /Configured Targets/);
  assert.match(output, /Effective Targets/);
  assert.match(output, /Observed Targets/);
  assert.match(output, /Rollback Targets/);
  assert.match(output, /last_known_good_version/);
  assert.match(output, /host_agent_last_known_good_version/);
  assert.match(output, /host_agent_last_automatic_rollback_reason/);
  assert.match(output, /artifact_current_version/);
  assert.match(output, /acp_worker_rollout/);
  assert.match(output, /acp-worker/);
  assert.doesNotMatch(output, /"scope_type":"host"/);
});

test("host deploy status filters by component", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const program = new Command();
  registerHostCommand(program, makeDeps(capture));

  await program.parseAsync([
    "node",
    "test",
    "host",
    "deploy",
    "status",
    "host-1",
    "--component",
    "conat-router",
  ]);

  assert.deepEqual(capture.runtimeDeploymentStatusRequests, ["host-1"]);
  assert.equal(capture.data.configured.length, 1);
  assert.equal(capture.data.configured[0].target_type, "artifact");
  assert.equal(capture.data.configured[0].target, "project-host");
  assert.equal(capture.data.effective.length, 1);
  assert.equal(capture.data.effective[0].target_type, "artifact");
  assert.equal(capture.data.effective[0].target, "project-host");
  assert.equal(capture.data.observed_artifacts.length, 1);
  assert.equal(capture.data.observed_artifacts[0].artifact, "project-host");
  assert.equal(capture.data.observed_artifacts[0].current_version, "bundle-v1");
  assert.equal(capture.data.observed_host_agent, undefined);
  assert.deepEqual(capture.data.observed_components, []);
  assert.equal(capture.data.observed_targets.length, 1);
  assert.equal(capture.data.rollback_targets.length, 1);
  assert.equal(capture.data.observed_targets[0].target_type, "artifact");
  assert.equal(capture.data.observed_targets[0].target, "project-host");
  assert.equal(capture.data.rollback_targets[0].target_type, "artifact");
  assert.equal(capture.data.rollback_targets[0].target, "project-host");
  assert.equal(
    capture.data.observed_targets[0].observed_version_state,
    "aligned",
  );
});

test("host deploy reconcile queues desired-state component reconcile", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const program = new Command();
  registerHostCommand(program, makeDeps(capture));

  await program.parseAsync([
    "node",
    "test",
    "host",
    "deploy",
    "reconcile",
    "host-1",
    "--component",
    "acp-worker",
    "--reason",
    "apply-desired-state",
    "--wait",
  ]);

  assert.deepEqual(capture.runtimeDeploymentReconciles, [
    {
      id: "host-1",
      components: ["acp-worker"],
      reason: "apply-desired-state",
    },
  ]);
  assert.equal(capture.data.host_id, "host-1");
  assert.equal(capture.data.op_id, "deploy-reconcile-host-1");
  assert.equal(capture.data.status, "succeeded");
  assert.deepEqual(capture.data.requested_components, ["acp-worker"]);
  assert.deepEqual(capture.data.reconciled_components, ["acp-worker"]);
});

test("host deploy rollback queues runtime rollback and waits for completion", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const program = new Command();
  registerHostCommand(program, makeDeps(capture));

  await program.parseAsync([
    "node",
    "test",
    "host",
    "deploy",
    "rollback",
    "host-1",
    "--component",
    "acp-worker",
    "--to-version",
    "bundle-v0",
    "--reason",
    "test rollback",
    "--wait",
  ]);

  assert.deepEqual(capture.runtimeDeploymentRollbacks, [
    {
      id: "host-1",
      target_type: "component",
      target: "acp-worker",
      version: "bundle-v0",
      last_known_good: false,
      reason: "test rollback",
    },
  ]);
  assert.equal(capture.data.host_id, "host-1");
  assert.equal(capture.data.op_id, "deploy-rollback-host-1");
  assert.equal(capture.data.status, "succeeded");
});

test("host rollback defaults to project-host artifact and waits for completion", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentRollbacks: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const program = new Command();
  registerHostCommand(program, makeDeps(capture));

  await program.parseAsync([
    "node",
    "test",
    "host",
    "rollback",
    "host-1",
    "--to",
    "bundle-v0",
    "--reason",
    "test high-level rollback",
  ]);

  assert.deepEqual(capture.runtimeDeploymentRollbacks, [
    {
      id: "host-1",
      target_type: "artifact",
      target: "project-host",
      version: "bundle-v0",
      last_known_good: false,
      reason: "test high-level rollback",
    },
  ]);
  assert.equal(capture.data.host_id, "host-1");
  assert.equal(capture.data.op_id, "deploy-rollback-host-1");
  assert.equal(capture.data.status, "succeeded");
});

test("host rollback --dry-run shows project-host stack targets", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentRollbacks: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const program = new Command();
  registerHostCommand(program, makeDeps(capture));

  await program.parseAsync([
    "node",
    "test",
    "host",
    "rollback",
    "host-1",
    "--dry-run",
  ]);

  assert.deepEqual(capture.runtimeDeploymentRollbacks, []);
  assert.deepEqual(capture.runtimeDeploymentStatusRequests, ["host-1"]);
  assert.equal(capture.data.rollback_version, "bundle-v0");
  assert.deepEqual(capture.data.affected_targets, [
    {
      target_type: "artifact",
      target: "project-host",
      desired_version: "bundle-v0",
    },
    {
      target_type: "component",
      target: "project-host",
      desired_version: "bundle-v0",
    },
    {
      target_type: "component",
      target: "conat-router",
      desired_version: "bundle-v0",
    },
    {
      target_type: "component",
      target: "conat-persist",
      desired_version: "bundle-v0",
    },
    {
      target_type: "component",
      target: "acp-worker",
      desired_version: "bundle-v0",
    },
  ]);
});

test("host deploy history lists host-scoped runtime deployment operations", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const program = new Command();
  registerHostCommand(program, makeDeps(capture));

  await program.parseAsync([
    "node",
    "test",
    "host",
    "deploy",
    "history",
    "host-1",
    "--limit",
    "10",
  ]);

  assert.deepEqual(capture.lroListRequests, [
    { scope_type: "host", scope_id: "host-1", include_completed: true },
  ]);
  assert.equal(capture.data.host_id, "host-1");
  assert.equal(capture.data.rows.length, 2);
  assert.equal(capture.data.rows[0].kind, "upgrade");
  assert.equal(capture.data.rows[0].requested, "project-host@latest");
  assert.equal(capture.data.rows[1].kind, "rollback");
  assert.equal(capture.data.rows[1].requested, "component:acp-worker");
  assert.equal(capture.data.rows[1].version, "bundle-v0");
});

test("host deploy rollback --wait emits deduplicated progress lines in human output", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const program = new Command();
  registerHostCommand(
    program,
    makeDeps(
      capture,
      {
        waitForLro: async (_ctx, op_id, opts) => {
          await opts?.onUpdate?.({
            op_id,
            status: "running",
            progress_summary: {
              phase: "waiting",
              target_type: "component",
              target: "acp-worker",
            },
            error: null,
          });
          await opts?.onUpdate?.({
            op_id,
            status: "running",
            progress_summary: {
              phase: "waiting",
              target_type: "component",
              target: "acp-worker",
            },
            error: null,
          });
          await opts?.onUpdate?.({
            op_id,
            status: "succeeded",
            progress_summary: {
              phase: "done",
              target_type: "component",
              target: "acp-worker",
              rollback_version: "bundle-v0",
            },
            error: null,
          });
          return {
            op_id,
            status: "succeeded",
            timedOut: false,
            error: undefined,
          };
        },
      },
      { json: false, output: "table" },
    ),
  );

  const stderr = await withStderrCapture(async () => {
    await program.parseAsync([
      "node",
      "test",
      "host",
      "deploy",
      "rollback",
      "host-1",
      "--component",
      "acp-worker",
      "--wait",
    ]);
  });

  assert.match(
    stderr,
    /host host-host-1 op=deploy-rollback-host-1 status=running phase=waiting target=component:acp-worker/,
  );
  assert.match(
    stderr,
    /host host-host-1 op=deploy-rollback-host-1 status=succeeded phase=done target=component:acp-worker rollback=bundle-v0/,
  );
  assert.equal((stderr.match(/status=running/g) ?? []).length, 1);
});

test("host deploy set upserts host-scoped desired state", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const program = new Command();
  registerHostCommand(program, makeDeps(capture));

  await program.parseAsync([
    "node",
    "test",
    "host",
    "deploy",
    "set",
    "--host",
    "host-1",
    "--component",
    "acp-worker",
    "--desired-version",
    "bundle-v2",
    "--policy",
    "drain_then_replace",
    "--drain-deadline-seconds",
    "3600",
    "--reason",
    "canary",
  ]);

  assert.deepEqual(capture.runtimeDeploymentSetRequests, [
    {
      scope_type: "host",
      id: "host-1",
      replace: false,
      deployments: [
        {
          target_type: "component",
          target: "acp-worker",
          desired_version: "bundle-v2",
          rollout_policy: "drain_then_replace",
          drain_deadline_seconds: 3600,
          rollout_reason: "canary",
        },
      ],
    },
  ]);
  assert.equal(capture.data.scope_type, "host");
  assert.equal(capture.data.host_id, "host-1");
  assert.equal(capture.data.deployments[0].desired_version, "bundle-v2");
});

test("host deploy set can explicitly align the project-host runtime stack", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const program = new Command();
  registerHostCommand(program, makeDeps(capture));

  await program.parseAsync([
    "node",
    "test",
    "host",
    "deploy",
    "set",
    "--global",
    "--artifact",
    "project-host",
    "--desired-version",
    "bundle-v2",
    "--align-runtime-stack",
  ]);

  assert.deepEqual(capture.runtimeDeploymentSetRequests, [
    {
      scope_type: "global",
      id: undefined,
      replace: false,
      align_runtime_stack: true,
      deployments: [
        {
          target_type: "artifact",
          target: "project-host",
          desired_version: "bundle-v2",
          rollout_policy: undefined,
          drain_deadline_seconds: undefined,
          rollout_reason: undefined,
        },
      ],
    },
  ]);
});

test("host deploy resume-default removes one host-scoped override", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const program = new Command();
  registerHostCommand(program, makeDeps(capture));

  await program.parseAsync([
    "node",
    "test",
    "host",
    "deploy",
    "resume-default",
    "host-1",
    "--artifact",
    "project-host",
  ]);

  assert.deepEqual(capture.runtimeDeploymentSetRequests, [
    {
      scope_type: "host",
      id: "host-1",
      replace: true,
      deployments: [
        {
          target_type: "component",
          target: "acp-worker",
          desired_version: "bundle-v1",
          rollout_policy: "drain_then_replace",
          drain_deadline_seconds: undefined,
          rollout_reason: undefined,
          metadata: undefined,
        },
      ],
    },
  ]);
  assert.equal(capture.data.removed, true);
  assert.equal(capture.data.target, "project-host");
});

test("host deploy resume-default --runtime-stack removes project-host stack component pins", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const deps = makeDeps(capture);
  const originalWithContext = deps.withContext;
  deps.withContext = async (command, label, fn) =>
    await originalWithContext(command, label, async (ctx) => {
      const originalList = ctx.hub.hosts.listHostRuntimeDeployments;
      ctx.hub.hosts.listHostRuntimeDeployments = async (opts) => {
        if (opts.scope_type === "host") {
          return [
            {
              scope_type: "host",
              scope_id: opts.id,
              host_id: opts.id,
              target_type: "component",
              target: "project-host",
              desired_version: "bundle-v1",
              rollout_reason: "automatic_project_host_local_rollback",
              requested_by: "acct-1",
              requested_at: "2026-04-15T00:00:00.000Z",
              updated_at: "2026-04-15T00:00:00.000Z",
            },
            {
              scope_type: "host",
              scope_id: opts.id,
              host_id: opts.id,
              target_type: "component",
              target: "acp-worker",
              desired_version: "bundle-v1",
              requested_by: "acct-1",
              requested_at: "2026-04-15T00:00:00.000Z",
              updated_at: "2026-04-15T00:00:00.000Z",
            },
          ];
        }
        return await originalList(opts);
      };
      return await fn(ctx);
    });

  const program = new Command();
  registerHostCommand(program, deps);

  await program.parseAsync([
    "node",
    "test",
    "host",
    "deploy",
    "resume-default",
    "host-1",
    "--artifact",
    "project-host",
    "--runtime-stack",
  ]);

  assert.deepEqual(capture.runtimeDeploymentSetRequests, [
    {
      scope_type: "host",
      id: "host-1",
      replace: true,
      deployments: [],
    },
  ]);
  assert.equal(capture.data.removed, true);
  assert.equal(capture.data.target, "project-host");
});

test("host deploy resume-default restricts --runtime-stack to project-host", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const program = new Command();
  registerHostCommand(program, makeDeps(capture));

  await assert.rejects(
    program.parseAsync([
      "node",
      "test",
      "host",
      "deploy",
      "resume-default",
      "host-1",
      "--artifact",
      "tools",
      "--runtime-stack",
    ]),
    /--runtime-stack requires --artifact project-host/,
  );
  assert.deepEqual(capture.runtimeDeploymentSetRequests, []);
});

test("host deploy resume-default --all-hosts removes overrides on every listed host", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const deps = makeDeps(capture, {
    listHosts: async (_ctx, opts) => {
      assert.deepEqual(opts, {
        include_deleted: false,
        admin_view: true,
      });
      return [
        { id: "cluster-host", name: "cluster-host", scope: "system" },
        { id: "dedicated-host", name: "dedicated-host", scope: "dedicated" },
      ];
    },
  });
  const program = new Command();
  registerHostCommand(program, deps);

  await program.parseAsync([
    "node",
    "test",
    "host",
    "deploy",
    "resume-default",
    "--all-hosts",
    "--artifact",
    "project-host",
  ]);

  assert.deepEqual(capture.runtimeDeploymentSetRequests, [
    {
      scope_type: "host",
      id: "cluster-host",
      replace: true,
      deployments: [
        {
          target_type: "component",
          target: "acp-worker",
          desired_version: "bundle-v1",
          rollout_policy: "drain_then_replace",
          drain_deadline_seconds: undefined,
          rollout_reason: undefined,
          metadata: undefined,
        },
      ],
    },
    {
      scope_type: "host",
      id: "dedicated-host",
      replace: true,
      deployments: [
        {
          target_type: "component",
          target: "acp-worker",
          desired_version: "bundle-v1",
          rollout_policy: "drain_then_replace",
          drain_deadline_seconds: undefined,
          rollout_reason: undefined,
          metadata: undefined,
        },
      ],
    },
  ]);
  assert.equal(capture.data.host_count, 2);
  assert.equal(capture.data.removed_count, 2);
  assert.deepEqual(
    capture.data.results.map((result) => result.host_id),
    ["cluster-host", "dedicated-host"],
  );
});

test("host deploy resume-default --all-hosts rejects a positional host", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const program = new Command();
  registerHostCommand(program, makeDeps(capture));

  await assert.rejects(
    () =>
      program.parseAsync([
        "node",
        "test",
        "host",
        "deploy",
        "resume-default",
        "host-1",
        "--all-hosts",
        "--artifact",
        "project-host",
      ]),
    /do not specify a host when using --all-hosts/,
  );
});

test("host logs accepts acp-worker as a runtime log source", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const program = new Command();
  registerHostCommand(program, makeDeps(capture));

  await program.parseAsync([
    "node",
    "test",
    "host",
    "logs",
    "host-1",
    "--source",
    "acp-worker",
    "--tail",
    "12",
  ]);

  assert.deepEqual(capture.hostRuntimeLogRequests, [
    { id: "host-1", lines: 12, source: "acp-worker" },
  ]);
  assert.equal(capture.data.host_id, "host-1");
  assert.equal(capture.data.source, "acp-worker");
  assert.equal(capture.data.lines, 12);
});

test("host logs --all returns all sources and preserves per-source errors", async () => {
  const capture: Capture = {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
  const deps = makeDeps(capture);
  const originalWithContext = deps.withContext;
  deps.withContext = async (command, label, fn) =>
    await originalWithContext(command, label, async (ctx) => {
      const originalGetHostRuntimeLog = ctx.hub.hosts.getHostRuntimeLog;
      ctx.hub.hosts.getHostRuntimeLog = async ({
        id,
        lines,
        source,
      }: {
        id: string;
        lines?: number;
        source?: string;
      }) => {
        if (source === "cloudflared") {
          capture.hostRuntimeLogRequests!.push({ id, lines, source });
          throw new Error("cloudflared service not enabled");
        }
        return await originalGetHostRuntimeLog({ id, lines, source });
      };
      return await fn(ctx);
    });
  const program = new Command();
  registerHostCommand(program, deps);

  await program.parseAsync([
    "node",
    "test",
    "host",
    "logs",
    "host-1",
    "--all",
    "--tail",
    "5",
  ]);

  assert.deepEqual(
    capture.hostRuntimeLogRequests?.map((request) => request.source),
    [...HOST_RUNTIME_LOG_SOURCES],
  );
  assert.equal(capture.data.host_id, "host-1");
  assert.deepEqual(capture.data.requested_sources, [
    ...HOST_RUNTIME_LOG_SOURCES,
  ]);
  assert.equal(capture.data.logs.length, HOST_RUNTIME_LOG_SOURCES.length);
  const cloudflared = capture.data.logs.find(
    (row: any) => row.requested_source === "cloudflared",
  );
  assert.ok(cloudflared);
  assert.match(cloudflared.error, /cloudflared service not enabled/);
  const bootstrap = capture.data.logs.find(
    (row: any) => row.requested_source === "bootstrap-reconcile",
  );
  assert.ok(bootstrap);
  assert.equal(bootstrap.source, "bootstrap-reconcile");
  assert.equal(bootstrap.lines, 5);
});

test("a host with no provider instance shows as deprovisioned", () => {
  assert.equal(
    hostDisplayStatus({ status: "off", provider_instance_id: null }),
    "deprovisioned",
  );
  assert.equal(
    hostDisplayStatus({ status: "off", provider_instance_id: "" }),
    "deprovisioned",
  );
  assert.equal(
    hostDisplayStatus({ status: "off", provider_instance_id: "i-123" }),
    "off",
  );
  assert.equal(
    hostDisplayStatus({ status: "running", provider_instance_id: null }),
    "running",
  );
  assert.equal(hostDisplayStatus({ status: "deprovisioned" }), "deprovisioned");
  assert.equal(hostDisplayStatus({}), "");
});

// --- real host resolution against a recording hub ------------------------

const UNLISTED_UUID = "77777777-7777-4777-8777-777777777777";
const ADMIN_LISTED_UUID = "99999999-9999-4999-8999-999999999999";
const READ_ONLY_CALLS = new Set(["hosts.listHosts", "system.getHostBay"]);

function newCapture(): Capture {
  return {
    upgrades: [],
    reconciles: [],
    rollouts: [],
    runtimeDeploymentReconciles: [],
    runtimeDeploymentStatusRequests: [],
    runtimeDeploymentSetRequests: [],
  };
}

// The command's own hub, with listHosts/getHostBay from the fixture and every
// call recorded, and the real core resolvers in place of the stubs.
function withRealHostResolution(
  deps: HostCommandDeps,
  fixture: {
    admin?: boolean;
    adminError?: Error;
    rows?: readonly any[];
    getHostBay?: (opts: { host_id: string }) => Promise<any>;
  },
) {
  const calls: string[] = [];
  const listHosts = async (opts: any) => {
    if (opts?.admin_view) {
      if (fixture.adminError) throw fixture.adminError;
      if (fixture.admin === false) throw new Error("not authorized");
    }
    return [...(fixture.rows ?? [])];
  };
  const getHostBay = async (opts: { host_id: string }) => {
    if (!fixture.getHostBay) throw new Error("host not found");
    return await fixture.getHostBay(opts);
  };
  const inner = deps.withContext;
  return {
    calls,
    deps: {
      ...deps,
      resolveHost: (ctx: any, id: string, opts?: any) =>
        resolveHostCore(ctx, id, opts),
      resolveHostTarget: (ctx: any, id: string) =>
        resolveHostTargetCore(ctx, id),
      withContext: (command: any, label: string, fn: any) =>
        inner(command, label, (ctx: any) => {
          const base = {
            ...ctx.hub,
            hosts: { ...ctx.hub.hosts, listHosts },
            system: { ...(ctx.hub.system ?? {}), getHostBay },
          };
          const hub = new Proxy(base, {
            get(target: any, group) {
              const api = target[group];
              if (typeof group !== "string" || api == null) return api;
              return new Proxy(api, {
                get(groupTarget: any, name) {
                  const value = groupTarget[name];
                  if (typeof value !== "function") return value;
                  return (...args: any[]) => {
                    calls.push(`${group}.${String(name)}`);
                    return value(...args);
                  };
                },
              });
            },
          });
          return fn({ ...ctx, hub });
        }),
    } as HostCommandDeps,
  };
}

function assertNoWrites(calls: string[]) {
  assert.deepEqual(
    calls.filter((name) => !READ_ONLY_CALLS.has(name)),
    [],
  );
}

async function runHost(deps: HostCommandDeps, args: string[]) {
  const program = new Command();
  program.exitOverride();
  registerHostCommand(program, deps);
  await program.parseAsync(["node", "test", "host", ...args]);
}

test("host scratch set refuses an unlisted host and a non-admin with zero writes", async () => {
  for (const [fixture, expected] of [
    [{ rows: [] }, HostNotFoundError],
    [{ admin: false, rows: [] }, HostAdminViewRequiredError],
  ] as const) {
    const capture = newCapture();
    const { deps, calls } = withRealHostResolution(makeDeps(capture), fixture);
    await assert.rejects(
      () =>
        runHost(deps, [
          "scratch",
          "set",
          UNLISTED_UUID,
          "--size-gb",
          "200",
          "--type",
          "ssd",
        ]),
      expected,
    );
    assertNoWrites(calls);
    assert.equal(capture.data, undefined);
  }
});

test("host machine-type refuses a non-admin before any write", async () => {
  const capture = newCapture();
  const { deps, calls } = withRealHostResolution(makeDeps(capture), {
    admin: false,
    rows: [{ id: ADMIN_LISTED_UUID, name: "own-host", status: "off" }],
  });
  await assert.rejects(
    () => runHost(deps, ["machine-type", ADMIN_LISTED_UUID, "n2-standard-4"]),
    HostAdminViewRequiredError,
  );
  assert.deepEqual(calls, ["hosts.listHosts"]);
  assert.deepEqual(capture.hostMachineUpdates, []);
});

test("host deploy set refuses an unconfirmed host and a failing list with zero writes", async () => {
  const deployArgs = (host: string) => [
    "deploy",
    "set",
    "--host",
    host,
    "--component",
    "acp-worker",
    "--desired-version",
    "bundle-v2",
  ];
  const unconfirmed = withRealHostResolution(makeDeps(newCapture()), {
    rows: [],
  });
  await assert.rejects(
    () => runHost(unconfirmed.deps, deployArgs(UNLISTED_UUID)),
    HostNotFoundError,
  );
  assertNoWrites(unconfirmed.calls);

  const listError = new Error("timeout waiting for hub response");
  const failing = withRealHostResolution(makeDeps(newCapture()), {
    adminError: listError,
  });
  await assert.rejects(
    () => runHost(failing.deps, deployArgs(UNLISTED_UUID)),
    listError,
  );
  assert.deepEqual(failing.calls, ["hosts.listHosts"]);
});

test("an admin deploys to and reads a host it neither owns nor was granted", async () => {
  const row = {
    id: ADMIN_LISTED_UUID,
    name: "someone-elses-host",
    status: "running",
  };
  const capture = newCapture();
  const set = withRealHostResolution(makeDeps(capture), { rows: [row] });
  await runHost(set.deps, [
    "deploy",
    "set",
    "--host",
    ADMIN_LISTED_UUID,
    "--component",
    "acp-worker",
    "--desired-version",
    "bundle-v2",
  ]);
  assert.equal(set.calls.includes("system.getHostBay"), false);
  assert.equal(capture.runtimeDeploymentSetRequests.length, 1);

  const status = withRealHostResolution(makeDeps(newCapture()), {
    rows: [row],
  });
  await runHost(status.deps, ["deploy", "status", ADMIN_LISTED_UUID]);
  assert.equal(status.calls.includes("system.getHostBay"), false);
});

test("host start refuses an unlisted, unconfirmed host with zero writes", async () => {
  const { deps, calls } = withRealHostResolution(makeDeps(newCapture()), {
    admin: false,
    rows: [],
  });
  await assert.rejects(
    () => runHost(deps, ["start", UNLISTED_UUID]),
    (err: any) =>
      err instanceof HostNotFoundError &&
      err.message ===
        `host ${UNLISTED_UUID} not found (or not visible to this account)`,
  );
  assertNoWrites(calls);
});

test("a name-only command shows a directory-confirmed host as not visible", async () => {
  const capture = newCapture();
  const { deps } = withRealHostResolution(makeDeps(capture), {
    rows: [],
    getHostBay: async ({ host_id }) => ({ host_id, bay_id: "bay-2" }),
  });
  await runHost(deps, [
    "deploy",
    "set",
    "--host",
    UNLISTED_UUID,
    "--component",
    "acp-worker",
    "--desired-version",
    "bundle-v2",
  ]);
  assert.equal(capture.runtimeDeploymentSetRequests.length, 1);
  assert.equal(
    capture.data.host_name,
    `${UNLISTED_UUID} ${NOT_VISIBLE_HOST_LABEL}`,
  );
  assert.equal(NOT_VISIBLE_HOST_LABEL, "(not visible to you)");
});

test("host bootstrap-status errors for an unknown host or a non-admin and prints nothing", async () => {
  for (const [fixture, expected] of [
    [{ rows: [] }, HostNotFoundError],
    [{ admin: false, rows: [] }, HostAdminViewRequiredError],
  ] as const) {
    const capture = newCapture();
    const { deps } = withRealHostResolution(makeDeps(capture), fixture);
    await assert.rejects(
      () => runHost(deps, ["bootstrap-status", UNLISTED_UUID]),
      expected,
    );
    assert.equal(capture.data, undefined);
  }
});

test("host bootstrap-status marks a real row without a lifecycle as absent", async () => {
  const row = { id: ADMIN_LISTED_UUID, name: "h", status: "running" };
  const json = newCapture();
  await runHost(withRealHostResolution(makeDeps(json), { rows: [row] }).deps, [
    "bootstrap-status",
    ADMIN_LISTED_UUID,
  ]);
  assert.equal(json.data.bootstrap_lifecycle, null);
  assert.equal(json.data.lifecycle_observed, false);
  assert.equal(json.data.status, "running");
  assert.equal(json.data.status_observed, true);
  assert.equal(
    json.data.absent_reason,
    "the host row has no bootstrap lifecycle",
  );

  const human = newCapture();
  await runHost(
    withRealHostResolution(
      makeDeps(human, {}, { json: false, output: "table" }),
      { rows: [{ id: ADMIN_LISTED_UUID, name: "h" }] },
    ).deps,
    ["bootstrap-status", ADMIN_LISTED_UUID],
  );
  assert.equal(
    human.data.bootstrap_lifecycle,
    "absent (the host row has no bootstrap lifecycle)",
  );
  assert.equal(human.data.status_observed, false);
});
