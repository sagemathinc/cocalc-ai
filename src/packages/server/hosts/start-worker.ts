import { randomUUID } from "node:crypto";
import { delay } from "awaiting";
import getLogger from "@cocalc/backend/logger";
import { conat } from "@cocalc/backend/conat";
import getPool from "@cocalc/database/pool";
import type { LroSummary } from "@cocalc/conat/hub/api/lro";
import type {
  HostBackupAllResult,
  HostSoftwareUpgradeTarget,
} from "@cocalc/conat/hub/api/hosts";
import {
  claimLroOps,
  createLro,
  getLro,
  touchLro,
  updateLro,
} from "@cocalc/server/lro/lro-db";
import { waitForDurableLroCompletion } from "@cocalc/server/lro/wait";
import { getEffectiveParallelOpsLimit } from "@cocalc/server/lro/worker-config";
import { publishStoredLroSummary } from "@cocalc/server/lro/publish-stored";
import { publishLroEvent } from "@cocalc/server/lro/stream";
import {
  assertHostOpStillAllowed,
  deleteHostInternal,
  drainHostInternal,
  forceDeprovisionHostInternal,
  isProjectHostLocalRollbackError,
  rollbackHostRuntimeDeploymentsInternal,
  rollbackProjectHostOverSshInternal,
  reconcileHostRuntimeDeploymentsInternal,
  observeHostArtifactVersionsInternal,
  reconcileHostSoftwareInternal,
  recordConvergedProjectHostUpgradeInternal,
  removeSelfHostConnectorInternal,
  restartHostInternal,
  rolloutComponentsForUpgradeResults,
  rolloutHostManagedComponentsInternal,
  startHostInternal,
  stopHostInternal,
  upgradeHostSoftwareInternal,
  hostSoftwareLifecycleOpRefusal,
} from "@cocalc/server/conat/api/hosts";
import {
  startProjectOnHost,
  stopProjectOnHost,
} from "@cocalc/server/project-host/control";
import {
  BILLING_RESCUE_FALLBACK_MS,
  BILLING_RESCUE_REVIEW_MS,
  DEDICATED_HOST_BILLING_DISK_GRACE_HOURS,
  billingRescueDiskDeletionTime,
} from "@cocalc/server/project-host/spend-enforcement";
import { getProject } from "@cocalc/server/projects/control/base";
import { loadProjectRuntimeSponsor } from "@cocalc/server/projects/runtime-sponsor-db";
import { markProjectRuntimeSlotRunning } from "@cocalc/server/projects/runtime-slot-run";
import {
  releaseProjectRuntimeSlot,
  reserveProjectRuntimeSlot,
} from "@cocalc/server/projects/runtime-slots";
import adminAlert from "@cocalc/server/messages/admin-alert";
import { stopSelfHostReverseTunnel } from "@cocalc/server/self-host/ssh-target";
import {
  beginPlannedProjectHostRuntimeTransition,
  endPlannedProjectHostRuntimeTransition,
} from "./runtime-transition";
import { migrateHostPublicRouteInternal } from "@cocalc/server/cloud/public-route";
import { getProviderContext } from "@cocalc/server/cloud/provider-context";
import { relocateHost } from "@cocalc/server/hosts/relocate";
import { enqueueCloudVmWork } from "@cocalc/server/cloud/db";
import { estimateDedicatedHostRate } from "@cocalc/server/project-host/spend";
import {
  hostLifecycleFenced,
  quiesceHostActivity,
  releaseRelocationLease,
  setRelocationNotice,
} from "@cocalc/server/hosts/maintenance";
import {
  BUMP_DESIRED_STATE_GENERATION,
  setHostDesiredState,
} from "@cocalc/server/hosts/desired-state";

const logger = getLogger("server:hosts:ops-worker");

const OWNER_TYPE = "hub" as const;
const LEASE_MS = 120_000;
const HEARTBEAT_MS = 15_000;
const TICK_MS = 5_000;
const DEFAULT_MAX_PARALLEL = 2;
const MAX_WAIT_MS = 2 * 60 * 60 * 1000;
const POLL_MS = 5_000;
const BACKUP_PARALLEL = 6;
const BACKUP_WAIT_MS = 6 * 60 * 60 * 1000;
const BACKUP_PROGRESS_MAX = 60;
const BACKUP_LRO_KIND = "project-backup";
const PROJECT_HOST_UPGRADE_CONVERGENCE_TIMEOUT_MS = 60_000;
const PROJECT_HOST_UPGRADE_CONVERGENCE_POLL_MS = 5_000;
const HOST_PROJECTS_RUNTIME_SLOT_TTL_MS = 30 * 60 * 1000;

const HOST_OP_KINDS = [
  "host-start",
  "host-stop",
  "host-restart",
  "host-drain",
  "host-backup-all",
  "host-stop-projects",
  "host-restart-projects",
  "host-reconcile-software",
  "host-reconcile-runtime-deployments",
  "host-rollback-runtime-deployments",
  "host-upgrade-software",
  "host-rollout-managed-components",
  "host-public-route",
  "host-relocate",
  "host-deprovision",
  "host-delete",
  "host-force-deprovision",
  "host-remove-connector",
] as const;

type HostOpKind = (typeof HOST_OP_KINDS)[number];

const WORKER_ID = randomUUID();

const progressSteps: Record<string, number> = {
  backups: 20,
  requesting: 35,
  draining: 60,
  waiting: 75,
  done: 100,
  canceled: 100,
};

type HostProjectRow = {
  project_id: string;
  last_edited: Date | null;
  last_changed: Date | null;
  last_backup: Date | null;
  state: { state?: string } | null;
  provisioned?: boolean | null;
};

type BackupCandidate = {
  project_id: string;
  reason: "running" | "dirty";
};

type HostBackupProjectRow = {
  project_id?: string;
  state?: string;
  provisioned?: boolean | null;
  last_edited?: Date | string | null;
  last_changed?: Date | string | null;
  last_backup?: Date | string | null;
  needs_backup?: boolean | null;
};

type HostProjectsActionResultRow = {
  project_id: string;
  status: "succeeded" | "failed" | "skipped";
  state?: string;
  error?: string;
};

class HostOpCanceledError extends Error {
  code = "host-op-canceled";

  constructor(message = "host op canceled") {
    super(message);
  }
}

let running = false;
let inFlight = 0;

// Never rejects, so a lost message does not change how an operation ends.
function publishSummary(summary: LroSummary) {
  return publishStoredLroSummary(summary);
}

function resolveProgress(step: string, progress?: number): number | undefined {
  return progress ?? progressSteps[step];
}

function progressEvent({
  op,
  step,
  message,
  detail,
  progress,
}: {
  op: LroSummary;
  step: string;
  message: string;
  detail?: any;
  progress?: number;
}) {
  void publishLroEvent({
    scope_type: op.scope_type,
    scope_id: op.scope_id,
    op_id: op.op_id,
    event: {
      type: "progress",
      ts: Date.now(),
      phase: step,
      message,
      progress: resolveProgress(step, progress),
      detail,
    },
  }).catch((err) =>
    logger.warn("failed to publish host op progress", {
      op_id: op.op_id,
      step,
      err: `${err}`,
    }),
  );
}

const TERMINAL_PROGRESS_STEPS = new Set([
  "done",
  "canceled",
  "readiness-unverified",
]);

// Progress detail fields kept on a failed op. The final "done" step replaces
// progress_summary, so without these a timeout no longer says which rollout
// phase it was in or how long each phase took.
const FAILED_DURING_DETAIL_FIELDS = [
  "rollout_phase",
  "rollout_phase_label",
  "rollout_phase_owner",
  "rollout_target_version",
  "rollout_observed_version",
  "rollout_previous_version",
  "rollout_deadline_at",
  "rollout_elapsed_ms",
  "phase_timings_ms",
] as const;

export function failedDuringProgress(
  last:
    | { step: string; message: string; detail?: any; started_at?: number }
    | undefined,
  now = Date.now(),
): Record<string, unknown> | undefined {
  if (last == null) return undefined;
  const out: Record<string, unknown> = {
    phase: last.step,
    message: last.message,
  };
  if (last.started_at != null) {
    // how long the op had been in this step when it failed
    out.step_elapsed_ms = Math.max(0, now - last.started_at);
  }
  const detail = last.detail;
  if (detail != null && typeof detail === "object") {
    for (const field of FAILED_DURING_DETAIL_FIELDS) {
      if (detail[field] != null) out[field] = detail[field];
    }
  }
  return out;
}

async function updateProgressSummary(
  op: LroSummary,
  update: {
    step: string;
    message: string;
    detail?: any;
    progress?: number;
  },
) {
  const progress = resolveProgress(update.step, update.progress);
  const updated = await updateLro({
    op_id: op.op_id,
    progress_summary: {
      phase: update.step,
      message: update.message,
      ...(progress != null ? { progress } : {}),
      ...(update.detail ?? {}),
    },
  });
  if (updated) {
    await publishSummary(updated);
  }
}

async function loadHostStatus(id: string) {
  const { rows } = await getPool().query(
    "SELECT id, status, metadata, maintenance, deleted, last_seen FROM project_hosts WHERE id=$1",
    [id],
  );
  return rows[0];
}

function parseTimestampMs(value?: string | Date): number | undefined {
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value.getTime() : undefined;
  }
  const text = `${value ?? ""}`.trim();
  if (!text) return undefined;
  const ms = new Date(text).getTime();
  return Number.isFinite(ms) ? ms : undefined;
}

function currentBootstrapFailure({
  row,
  since,
}: {
  row: any;
  since?: number;
}): string | undefined {
  if (!since) return undefined;
  const metadata = row?.metadata ?? {};
  const bootstrap = metadata.bootstrap ?? {};
  const bootstrapStatus = `${bootstrap.status ?? ""}`.trim().toLowerCase();
  const bootstrapUpdatedMs = parseTimestampMs(bootstrap.updated_at);
  const bootstrapMessage = `${bootstrap.message ?? ""}`.trim() || undefined;
  if (
    bootstrapStatus === "error" &&
    bootstrapUpdatedMs != null &&
    bootstrapUpdatedMs >= since
  ) {
    return bootstrapMessage ?? "host bootstrap failed";
  }
  const lifecycle = metadata.bootstrap_lifecycle ?? {};
  const lifecycleStatus = `${lifecycle.summary_status ?? ""}`
    .trim()
    .toLowerCase();
  const lifecycleStartedMs = parseTimestampMs(
    lifecycle.last_reconcile_started_at,
  );
  const lifecycleFinishedMs = parseTimestampMs(
    lifecycle.last_reconcile_finished_at,
  );
  if (
    lifecycleStatus === "error" &&
    // A queued request can update bootstrap/last_action while retaining an old
    // lifecycle error. Only the lifecycle attempt's own timestamps count.
    (lifecycleStartedMs != null
      ? lifecycleStartedMs >= since
      : lifecycleFinishedMs != null && lifecycleFinishedMs >= since)
  ) {
    return (
      `${lifecycle.last_error ?? ""}`.trim() ||
      `${lifecycle.summary_message ?? ""}`.trim() ||
      bootstrapMessage ||
      "host bootstrap failed"
    );
  }
  return undefined;
}

function projectHostLastKnownGoodVersion(row: any): string | undefined {
  return (
    `${row?.metadata?.host_agent?.project_host?.last_known_good_version ?? row?.metadata?.observed_host_agent?.project_host?.last_known_good_version ?? ""}`.trim() ||
    undefined
  );
}

function projectHostInstalledVersion(row: any): string | undefined {
  return (
    `${row?.metadata?.software?.project_host ?? row?.version ?? ""}`.trim() ||
    undefined
  );
}

function requestedProjectHostUpgradeVersion(
  targets?: HostSoftwareUpgradeTarget[],
): string | undefined {
  return (
    `${targets?.find((target) => target.artifact === "project-host")?.version ?? ""}`.trim() ||
    undefined
  );
}

function projectHostRestartWasScheduled(response: any): boolean {
  return (response?.results ?? []).some(
    (result: any) =>
      result?.component === "project-host" &&
      result?.action === "restart_scheduled",
  );
}

function delayedProjectHostConvergenceRolloutComponents({
  targets,
  alignRuntimeStack,
}: {
  targets?: HostSoftwareUpgradeTarget[];
  alignRuntimeStack?: boolean;
}) {
  return rolloutComponentsForUpgradeResults([], {
    targets,
    alignRuntimeStack,
  }).filter((component) => component !== "project-host");
}

function redundantProjectHostRollbackReason({
  row,
  rollbackVersion,
}: {
  row: any;
  rollbackVersion?: string;
}): string | undefined {
  const rollback = `${rollbackVersion ?? ""}`.trim();
  if (!rollback) return undefined;
  return projectHostInstalledVersion(row) === rollback
    ? "host_already_running_rollback_version"
    : undefined;
}

function completedProjectHostUpgradeVersion({
  row,
  targetVersion,
  previousVersion,
  previousSessionId,
}: {
  row: any;
  targetVersion?: string;
  previousVersion?: string;
  // The host's session when the upgrade began: completion without a reply
  // needs evidence that project-host was replaced since then.
  previousSessionId?: string;
}): string | undefined {
  const target = `${targetVersion ?? ""}`.trim();
  const previous = `${previousVersion ?? ""}`.trim();
  const installedVersion = projectHostInstalledVersion(row);
  const lastKnownGoodVersion = projectHostLastKnownGoodVersion(row);
  if (!installedVersion || !lastKnownGoodVersion) {
    return undefined;
  }
  // Already on the target: nothing shows that this upgrade did anything.
  if (target && previous && target === previous) {
    return undefined;
  }
  const previousSession = `${previousSessionId ?? ""}`.trim();
  if (previousSession) {
    const session = `${row?.metadata?.host_session_id ?? ""}`.trim();
    if (!session || session === previousSession) {
      return undefined;
    }
  }
  if (target) {
    return installedVersion === target && lastKnownGoodVersion === target
      ? target
      : undefined;
  }
  if (installedVersion !== lastKnownGoodVersion) {
    return undefined;
  }
  if (previous && installedVersion === previous) {
    return undefined;
  }
  return installedVersion;
}

async function waitForCompletedProjectHostUpgrade({
  host_id,
  targetVersion,
  previousVersion,
  previousSessionId,
  timeoutMs = PROJECT_HOST_UPGRADE_CONVERGENCE_TIMEOUT_MS,
  pollMs = PROJECT_HOST_UPGRADE_CONVERGENCE_POLL_MS,
}: {
  host_id: string;
  targetVersion?: string;
  previousVersion?: string;
  previousSessionId?: string;
  timeoutMs?: number;
  pollMs?: number;
}): Promise<string | undefined> {
  const target = `${targetVersion ?? ""}`.trim();
  const previous = `${previousVersion ?? ""}`.trim();
  if (!target && !previous) return undefined;
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const row = await loadHostStatus(host_id);
    const converged = completedProjectHostUpgradeVersion({
      row,
      targetVersion: target,
      previousVersion: previous,
      previousSessionId,
    });
    if (converged) {
      return converged;
    }
    await delay(pollMs);
  }
  const finalRow = await loadHostStatus(host_id);
  return completedProjectHostUpgradeVersion({
    row: finalRow,
    targetVersion: target,
    previousVersion: previous,
    previousSessionId,
  });
}

interface HostReadinessAttempt {
  workId?: string;
  since: number;
  action: "start" | "restart" | "hard_restart";
  provider: string;
  requiresIdentityChange: boolean;
  previousBootId?: string;
  previousSessionId?: string;
}

function missingReadinessIdentity(attempt: HostReadinessAttempt): boolean {
  return (
    attempt.requiresIdentityChange &&
    !(attempt.provider === "self-host"
      ? attempt.previousSessionId
      : attempt.previousBootId)
  );
}

class HostReadinessUnverifiedError extends Error {
  readonly result;

  constructor(attempt: HostReadinessAttempt) {
    super(
      `${attempt.provider} recovery request acknowledged, but reboot completion and application readiness are unverified: no pre-operation ${attempt.provider === "self-host" ? "host session" : "boot"} identity was available. The request was sent; it may still be in progress. Check host bootstrap logs and telemetry before retrying.`,
    );
    this.result = {
      cloud_work_id: attempt.workId,
      provider_action: attempt.action,
      provider_request_acknowledged: true,
      readiness: "unverified" as const,
      reason: "missing_pre_operation_identity",
    };
  }
}

function hostReadinessAttempt(
  kind: HostOpKind,
  input: any,
  row: any,
  since: number,
): HostReadinessAttempt | undefined {
  if (kind !== "host-start" && kind !== "host-restart") return;
  const metadata = row?.metadata ?? {};
  const provider = `${metadata.machine?.cloud ?? ""}`.trim();
  // Local/no-provider hosts deliberately simulate lifecycle without a VM.
  if (!provider || provider === "local") return;
  // Lambda starts an existing instance by requesting a reboot. New-instance
  // provisioning and genuine starts on other providers need no identity change.
  const requiresIdentityChange =
    kind === "host-restart" ||
    (provider === "lambda" &&
      !!metadata.runtime?.instance_id &&
      !metadata.reprovision_required);
  const previousBootId = `${metadata.host_boot_id ?? ""}`.trim() || undefined;
  const previousSessionId =
    `${metadata.host_session_id ?? ""}`.trim() || undefined;
  // First-bootstrap failures may never register an identity. Preserve in-place
  // recovery dispatch, but do not certify those requests as completed reboots.
  return {
    since,
    action:
      kind === "host-start"
        ? "start"
        : input?.mode === "hard"
          ? "hard_restart"
          : "restart",
    provider,
    requiresIdentityChange,
    previousBootId,
    previousSessionId,
  };
}

async function loadHostActionCompletion(
  host_id: string,
  attempt: HostReadinessAttempt,
  query: (sql: string, params: any[]) => Promise<{ rows: any[] }> = (
    sql,
    params,
  ) => getPool().query(sql, params),
): Promise<number | undefined> {
  if (!attempt.workId)
    throw new Error("missing cloud work identity for host readiness");
  const { rows } = await query(
    `SELECT state, error, updated_at FROM cloud_vm_work
     WHERE id=$1 AND vm_id=$2 AND action=$3`,
    [attempt.workId, host_id, attempt.action],
  );
  const work = rows[0];
  if (!work) throw new Error("host lifecycle work not found");
  if (work.state === "failed" || (work.state === "done" && work.error)) {
    throw new Error(work.error || "host lifecycle work failed");
  }
  return work.state === "done" ? parseTimestampMs(work.updated_at) : undefined;
}

// Wait until one cloud work item has finished (it may write back the whole
// metadata object it read when it started). Throws if it failed.
async function waitForCloudWorkFinished({
  host_id,
  workId,
  action,
  shouldStop,
  query,
  delayFn = delay,
  pollMs = POLL_MS,
}: {
  host_id: string;
  workId: string;
  action: string;
  shouldStop?: () => Promise<boolean>;
  query?: (sql: string, params: any[]) => Promise<{ rows: any[] }>;
  delayFn?: (ms: number) => Promise<unknown>;
  pollMs?: number;
}): Promise<void> {
  for (;;) {
    const done = await loadHostActionCompletion(
      host_id,
      { workId, action } as HostReadinessAttempt,
      query,
    );
    if (done != null) return;
    if (await shouldStop?.()) {
      throw new Error(`${action} work ${workId} did not finish in time`);
    }
    await delayFn(pollMs);
  }
}

function hostApplicationReady(
  row: any,
  attempt: HostReadinessAttempt,
  completedAt?: number,
): boolean {
  const lastSeen = parseTimestampMs(row.last_seen);
  // Work completion only proves the provider call returned. Asynchronous reboot
  // APIs may still be running the old VM, so reboot paths also require identity.
  if (completedAt == null || lastSeen == null || lastSeen <= completedAt)
    return false;
  if (!attempt.requiresIdentityChange) return true;
  const metadata = row.metadata ?? {};
  if (attempt.provider !== "self-host" && attempt.previousBootId) {
    return (
      !!metadata.host_boot_id &&
      metadata.host_boot_id !== attempt.previousBootId
    );
  }
  if (attempt.provider === "self-host" && attempt.previousSessionId) {
    return (
      !!metadata.host_session_id &&
      metadata.host_session_id !== attempt.previousSessionId
    );
  }
  return false;
}

async function waitForHostStatus({
  host_id,
  desired,
  failOn,
  allowDeleted,
  onUpdate,
  bootstrapFailureSince,
  readinessAttempt,
  loadActionCompletion = loadHostActionCompletion,
  shouldCancel,
  loadStatus = loadHostStatus,
  delayFn = delay,
  pollMs = POLL_MS,
}: {
  host_id: string;
  desired: string[];
  failOn?: string[];
  allowDeleted?: boolean;
  onUpdate: (status: string, metadata?: any) => Promise<void>;
  bootstrapFailureSince?: number;
  readinessAttempt?: HostReadinessAttempt;
  loadActionCompletion?: typeof loadHostActionCompletion;
  shouldCancel?: () => Promise<boolean>;
  loadStatus?: typeof loadHostStatus;
  delayFn?: (ms: number) => Promise<void>;
  pollMs?: number;
}) {
  const startedAt = Date.now();
  let lastStatus = "";
  while (Date.now() - startedAt < MAX_WAIT_MS) {
    if ((await shouldCancel?.()) === true) {
      throw new HostOpCanceledError();
    }
    const row = await loadStatus(host_id);
    if (!row) {
      throw new Error("host not found");
    }
    if (row.deleted) {
      if (allowDeleted) {
        return {
          status: "deleted",
          metadata: row.metadata ?? {},
          deleted: true,
        };
      }
      throw new Error("host deleted");
    }
    const status = String(row.status ?? "");
    if (status && status !== lastStatus) {
      lastStatus = status;
      await onUpdate(status, row.metadata ?? {});
    }
    const bootstrapFailure = currentBootstrapFailure({
      row,
      since: bootstrapFailureSince,
    });
    if (bootstrapFailure) {
      throw new Error(bootstrapFailure);
    }
    const completedAt = readinessAttempt
      ? await loadActionCompletion(host_id, readinessAttempt)
      : undefined;
    if (
      readinessAttempt &&
      completedAt != null &&
      missingReadinessIdentity(readinessAttempt)
    ) {
      throw new HostReadinessUnverifiedError(readinessAttempt);
    }
    if (
      desired.includes(status) &&
      (!readinessAttempt ||
        hostApplicationReady(row, readinessAttempt, completedAt))
    ) {
      return { status, metadata: row.metadata ?? {} };
    }
    if (failOn && failOn.includes(status)) {
      const lastError = row.metadata?.last_error;
      throw new Error(
        lastError ? `host ${status}: ${lastError}` : `host ${status}`,
      );
    }
    await delayFn(pollMs);
  }
  throw new Error(`timeout waiting for host: ${desired.join(", ")}`);
}

async function waitForHostHeartbeat({
  host_id,
  since,
  failOn,
  shouldCancel,
  loadStatus = loadHostStatus,
  delayFn = delay,
}: {
  host_id: string;
  since: number;
  failOn?: string[];
  shouldCancel?: () => Promise<boolean>;
  loadStatus?: typeof loadHostStatus;
  delayFn?: (ms: number) => Promise<void>;
}) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < MAX_WAIT_MS) {
    if ((await shouldCancel?.()) === true) {
      throw new HostOpCanceledError();
    }
    const row = await loadStatus(host_id);
    if (!row || row.deleted) {
      throw new Error("host not found");
    }
    const status = `${row.status ?? ""}`;
    if (failOn?.includes(status)) {
      throw new Error(`host status is ${status} while waiting for heartbeat`);
    }
    const lastSeen = row.last_seen
      ? new Date(row.last_seen as any).getTime()
      : 0;
    if (lastSeen && lastSeen >= since) {
      return { last_seen: row.last_seen };
    }
    await delayFn(POLL_MS);
  }
  throw new Error("timeout waiting for host heartbeat");
}

// Override only for staging tests of the rollback path.
const RELOCATION_START_TIMEOUT_MS =
  Number(process.env.COCALC_HOST_RELOCATION_START_TIMEOUT_MS) || 20 * 60 * 1000;

async function runHostRelocation({
  op_id,
  host_id,
  account_id,
  input,
  progressStep,
  shouldCancel,
}: {
  op_id: string;
  host_id: string;
  account_id: string;
  input: any;
  progressStep: (
    step: string,
    message: string,
    detail?: any,
    progress?: number,
  ) => Promise<void>;
  shouldCancel: () => Promise<boolean>;
}) {
  const pool = getPool();
  const loadHost = async () => {
    const { rows } = await pool.query(
      "SELECT * FROM project_hosts WHERE id=$1 AND deleted IS NULL",
      [host_id],
    );
    if (!rows[0]) throw new Error("host not found");
    return rows[0];
  };
  const waitFor = async (
    desired: string[],
    failOn: string[],
    timeoutMs?: number,
  ) => {
    const deadline = timeoutMs ? Date.now() + timeoutMs : undefined;
    try {
      return await waitForHostStatus({
        host_id,
        desired,
        failOn,
        shouldCancel: async () =>
          (await shouldCancel()) || (deadline != null && Date.now() > deadline),
        onUpdate: async () => {},
      });
    } catch (err) {
      if (deadline != null && Date.now() > deadline) {
        throw new Error(
          `host did not reach ${desired.join("/")} within ${Math.round(timeoutMs! / 60_000)} minutes`,
        );
      }
      throw err;
    }
  };
  const providerFor = async () => {
    const row = await loadHost();
    return await getProviderContext("gcp", { region: row.region });
  };
  const lease_id = `${input?.lease_id ?? ""}`.trim();
  const current = await loadHost();
  if (!lease_id || current.maintenance?.lease_id !== lease_id) {
    throw new Error("this relocation does not hold the host's lease");
  }
  try {
    // Until the maintenance window begins nothing has been changed. After
    // that a host must never be left half moved, whoever ordered the move.
    if (current.maintenance.state === "preparing") {
      await assertHostOpStillAllowed({
        kind: "host-relocate",
        account_id,
        id: host_id,
      });
    }
    return await relocateHostWithLease();
  } catch (err) {
    // Failed before its window (planning, preflight, backups, warm
    // snapshot): nothing changed, so give the host back.
    const after = await loadHost().catch(() => undefined);
    const notice = after?.maintenance;
    if (notice?.lease_id === lease_id && notice?.state === "preparing") {
      await releaseRelocationLease({ host_id, lease_id });
    }
    throw err;
  }

  async function relocateHostWithLease() {
    return await relocateHost({
      host_id,
      op_id,
      input: {
        zone: input?.zone,
        machine_type: input?.machine_type,
        expected_minutes: input?.expected_minutes,
        message: input?.message,
        skip_backups: !!input?.skip_backups,
        keep_snapshot: !!input?.keep_snapshot,
      },
      deps: {
        loadHost,
        updateHost: async ({ metadata, region }) => {
          await pool.query(
            `UPDATE project_hosts
             SET metadata=$2, region=COALESCE($3, region), updated=NOW()
           WHERE id=$1 AND deleted IS NULL`,
            [host_id, metadata, region ?? null],
          );
        },
        setMaintenance: async (notice) =>
          await setRelocationNotice({ host_id, lease_id, notice }),
        provider: async () => {
          const { entry, creds } = await providerFor();
          return { provider: entry.provider, creds };
        },
        machineTypeShape: async (zone, machine_type) => {
          const { entry, creds } = await providerFor();
          const types = (await entry.provider.listZoneMachineTypes?.(
            zone,
            creds,
          )) as Array<{ name: string; guestCpus?: number; memoryMb?: number }>;
          const match = (types ?? []).find(
            (type) => type.name === machine_type,
          );
          if (!match) return undefined;
          return {
            cpu: Number(match.guestCpus ?? 0),
            ram_gb: Math.round(Number(match.memoryMb ?? 0) / 1024),
          };
        },
        backupProjects: async () =>
          await ensureHostBackups({
            host_id,
            account_id,
            skip_backups: false,
            progressStep,
            shouldCancel,
          }),
        stopHost: async () => {
          await stopHostInternal({ account_id, id: host_id });
          await waitFor(["off"], ["error"]);
        },
        // Not deleteHostInternal: on a host without a runtime that deletes
        // the host row, and a user deprovision may clear project provisioning.
        deprovisionHost: async () => {
          await pool.query(
            `UPDATE project_hosts
             SET status='deprovisioning',
                 metadata = jsonb_set(COALESCE(metadata, '{}'::jsonb), '{desired_state}', '"stopped"'),
                 ${BUMP_DESIRED_STATE_GENERATION},
                 updated=NOW()
           WHERE id=$1 AND deleted IS NULL`,
            [host_id],
          );
          await enqueueCloudVmWork({
            vm_id: host_id,
            action: "delete",
            payload: { provider: "gcp", source: "host-relocation" },
          });
          await waitFor(["deprovisioned"], ["error"]);
        },
        setDesiredState: async (state) => {
          await setHostDesiredState({ db: pool, host_id, state });
        },
        quiesceCloudWork: async () =>
          await quiesceHostActivity({
            host_id,
            own_op_id: op_id,
            onWait: async (activity) =>
              await progressStep(
                "fence",
                "waiting for other work on the host to finish",
                { host_id, ...activity },
              ),
          }),
        startHost: async (opts) => {
          const startedAt = Date.now();
          let workId: string | undefined;
          await startHostInternal({
            account_id,
            id: host_id,
            onWorkQueued: (id) => {
              workId = id;
            },
          });
          // Bounded, so a target without capacity rolls back instead of
          // holding the maintenance window open.
          const timeoutMs = opts?.rollback
            ? undefined
            : RELOCATION_START_TIMEOUT_MS;
          await waitFor(
            ["running"],
            ["error", "off", "stopped", "deprovisioned"],
            timeoutMs,
          );
          await waitForHostHeartbeat({ host_id, since: startedAt });
          // The start handler can still be finishing (network reconcile)
          // after the host heartbeats, and then writes back the metadata it
          // read: relocation's final writes must come after it.
          if (workId) {
            const deadline = timeoutMs ? startedAt + timeoutMs : undefined;
            await waitForCloudWorkFinished({
              host_id,
              workId,
              action: "start",
              shouldStop: async () =>
                (await shouldCancel()) ||
                (deadline != null && Date.now() > deadline),
            });
          }
        },
        preflight: async (target) => {
          const row = await loadHost();
          const machine = row.metadata?.machine ?? {};
          const rate = await estimateDedicatedHostRate({
            provider: "gcp",
            region: target.region,
            zone: target.zone,
            machine_type: target.machine_type,
            disk_gb: machine.disk_gb,
            disk_type: machine.disk_type,
            storage_mode: machine.storage_mode,
            pricing_model: row.metadata?.pricing_model,
            billing_state: "running",
          });
          if (!rate) {
            throw new Error(
              `no price for ${target.machine_type} in ${target.region}; the host could not be started there`,
            );
          }
        },
        progress: async (step, message, detail) =>
          await progressStep(step, message, { host_id, ...(detail ?? {}) }),
        shouldCancel,
        alert: async (subject, body) => {
          await adminAlert({ subject, body, dedupBySubject: true });
        },
      },
    });
  }
}

async function loadHostProjects(host_id: string): Promise<HostProjectRow[]> {
  const { rows } = await getPool().query<HostProjectRow>(
    `
      SELECT
        project_id,
        last_edited,
        (to_jsonb(projects)->>'last_changed')::TIMESTAMP AS last_changed,
        last_backup,
        state,
        provisioned
      FROM projects
      WHERE host_id=$1
        AND deleted IS NOT true
    `,
    [host_id],
  );
  return rows;
}

async function loadProjectState(project_id: string): Promise<string> {
  const { rows } = await getPool().query<{ state: { state?: string } | null }>(
    "SELECT state FROM projects WHERE project_id=$1",
    [project_id],
  );
  const rawState = rows[0]?.state ?? null;
  if (rawState && typeof rawState === "object") {
    return `${rawState.state ?? ""}`.trim();
  }
  return "";
}

async function waitForProjectStopped(project_id: string): Promise<string> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < MAX_WAIT_MS) {
    const state = await loadProjectState(project_id);
    if (!isProjectRunning(state)) {
      return state || "stopped";
    }
    await delay(POLL_MS);
  }
  throw new Error(`timeout waiting for project ${project_id} to stop`);
}

async function releaseProjectRuntimeSlotAfterHostStop({
  host_id,
  project_id,
}: {
  host_id: string;
  project_id: string;
}) {
  const sponsor = await loadProjectRuntimeSponsor(project_id);
  const released = await releaseProjectRuntimeSlot({
    sponsor_account_id: sponsor.sponsor_account_id,
    project_id,
  });
  if (!released) {
    logger.warn("host project stop found no active runtime slot to release", {
      host_id,
      project_id,
      sponsor_account_id: sponsor.sponsor_account_id,
    });
  }
}

async function restartProjectWithRuntimeSlot({
  actor_account_id,
  host_id,
  project_id,
}: {
  actor_account_id?: string;
  host_id: string;
  project_id: string;
}) {
  const sponsor = await loadProjectRuntimeSponsor(project_id);
  let reserved = false;
  try {
    await reserveProjectRuntimeSlot({
      ...sponsor,
      project_id,
      actor_account_id,
      reason: "host-restart-projects",
      state: "starting",
      ttl_ms: HOST_PROJECTS_RUNTIME_SLOT_TTL_MS,
      metadata: { host_id, restarted_by: "host-restart-projects" },
    });
    reserved = true;
    await stopProjectOnHost(project_id);
    await waitForProjectStopped(project_id);
    await getProject(project_id).computeQuota();
    await startProjectOnHost(project_id, {
      ...(actor_account_id ? { account_id: actor_account_id } : {}),
    });
    await markProjectRuntimeSlotRunning({
      sponsor_account_id: sponsor.sponsor_account_id,
      project_id,
      host_id: sponsor.host_id ?? host_id,
      ttl_ms: HOST_PROJECTS_RUNTIME_SLOT_TTL_MS,
      metadata: { host_id, restarted_by: "host-restart-projects" },
    });
  } catch (err) {
    if (reserved) {
      await releaseProjectRuntimeSlot({
        sponsor_account_id: sponsor.sponsor_account_id,
        project_id,
        state: "failed",
      }).catch((releaseErr) => {
        logger.warn(
          "failed to release runtime slot after host project restart failure",
          {
            host_id,
            project_id,
            sponsor_account_id: sponsor.sponsor_account_id,
            err: `${releaseErr}`,
          },
        );
      });
    }
    throw err;
  }
}

async function runHostProjectsAction({
  action,
  host_id,
  input,
  shouldCancel,
  progressStep,
}: {
  action: "stop" | "restart";
  host_id: string;
  input: any;
  shouldCancel: () => Promise<boolean>;
  progressStep: (
    step: string,
    message: string,
    detail?: any,
    progress?: number,
  ) => Promise<void>;
}) {
  const requestedProjects = Array.isArray(input?.projects)
    ? input.projects
    : [];
  const total = requestedProjects.length;
  const parallel = Math.max(1, Math.min(32, Number(input?.parallel ?? 4) || 4));
  const actor_account_id = `${input?.account_id ?? ""}`.trim() || undefined;
  const results: HostProjectsActionResultRow[] = [];
  let completed = 0;
  let failed = 0;
  let skipped = 0;

  const updateProgress = async (message: string) => {
    const done = completed + failed + skipped;
    const progress = total ? Math.round((done / total) * 100) : 100;
    await progressStep(
      "projects",
      message,
      {
        host_id,
        action,
        total,
        completed,
        failed,
        skipped,
      },
      progress,
    );
  };

  await updateProgress(
    total
      ? `${action} queued for ${total} project${total === 1 ? "" : "s"}`
      : `no projects matched ${action} target set`,
  );

  if (!total) {
    return {
      host_id,
      action,
      state_filter: `${input?.state_filter ?? "running"}`,
      project_state: `${input?.project_state ?? ""}`.trim() || undefined,
      risk_only: !!input?.risk_only,
      free_only: !!input?.free_only,
      total,
      succeeded: completed,
      failed,
      skipped,
      projects: results,
    };
  }

  const queue = [...requestedProjects];
  const worker = async () => {
    while (queue.length > 0) {
      if (await shouldCancel()) {
        throw new HostOpCanceledError();
      }
      const next = queue.shift();
      if (!next) return;
      const project_id = `${next.project_id ?? ""}`.trim();
      const state = `${next.state ?? ""}`.trim();
      if (!project_id) continue;
      try {
        await progressStep("projects", `${action} ${project_id}`, {
          host_id,
          action,
          project_id,
          state,
        });
        if (action === "stop") {
          // The host operation has already authorized the operator against the
          // host and captured projects assigned to that host. Do not require
          // the host operator to also be a collaborator on every project.
          await stopProjectOnHost(project_id);
          await waitForProjectStopped(project_id);
          await releaseProjectRuntimeSlotAfterHostStop({ host_id, project_id });
        } else {
          if (!isProjectRunning(state)) {
            skipped += 1;
            results.push({
              project_id,
              status: "skipped",
              state,
              error: "restart is limited to running projects",
            });
            continue;
          }
          await restartProjectWithRuntimeSlot({
            actor_account_id,
            host_id,
            project_id,
          });
        }
        completed += 1;
        results.push({ project_id, status: "succeeded", state });
      } catch (err) {
        failed += 1;
        results.push({
          project_id,
          status: "failed",
          state,
          error: `${err}`,
        });
      } finally {
        await updateProgress(
          `${action} ${completed + failed + skipped}/${total} project${total === 1 ? "" : "s"}`,
        );
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(parallel, total) }, () => worker()),
  );

  return {
    host_id,
    action,
    state_filter: `${input?.state_filter ?? "running"}`,
    project_state: `${input?.project_state ?? ""}`.trim() || undefined,
    risk_only: !!input?.risk_only,
    free_only: !!input?.free_only,
    total,
    succeeded: completed,
    failed,
    skipped,
    projects: results,
  };
}

function isProjectRunning(state?: string | null): boolean {
  return state === "running" || state === "starting";
}

function needsBackup(row: HostProjectRow): BackupCandidate | undefined {
  const state = row.state?.state ?? null;
  if (isProjectRunning(state)) {
    return { project_id: row.project_id, reason: "running" };
  }
  if (!row.provisioned) {
    return undefined;
  }
  const lastChanged = row.last_changed
    ? new Date(row.last_changed).getTime()
    : row.last_edited
      ? new Date(row.last_edited).getTime()
      : 0;
  const lastBackup = row.last_backup ? new Date(row.last_backup).getTime() : 0;
  if (!lastChanged) {
    return { project_id: row.project_id, reason: "dirty" };
  }
  if (!lastBackup || lastChanged > lastBackup) {
    return { project_id: row.project_id, reason: "dirty" };
  }
  return undefined;
}

function isMissingProjectVolumeError(err: unknown): boolean {
  const text = `${(err as any)?.message ?? err ?? ""}`.toLowerCase();
  return (
    text.includes("project volume does not exist") ||
    text.includes("no such btrfs subvolume")
  );
}

async function markProjectMissingVolume({
  project_id,
  host_id,
}: {
  project_id: string;
  host_id: string;
}) {
  await getPool().query(
    `
      UPDATE projects
      SET provisioned=FALSE,
          provisioned_checked_at=NOW()
      WHERE project_id=$1
        AND host_id=$2
        AND deleted IS NOT TRUE
        AND provisioned IS DISTINCT FROM FALSE
    `,
    [project_id, host_id],
  );
}

async function createProjectBackupOp({
  project_id,
  account_id,
}: {
  project_id: string;
  account_id: string;
}): Promise<LroSummary> {
  const op = await createLro({
    kind: BACKUP_LRO_KIND,
    scope_type: "project",
    scope_id: project_id,
    created_by: account_id,
    routing: "hub",
    input: { project_id },
    status: "queued",
  });
  // Not awaited: the backup is queued in the database, and the host operation
  // waits for that, not for this message.
  void publishStoredLroSummary(op);
  publishLroEvent({
    scope_type: op.scope_type,
    scope_id: op.scope_id,
    op_id: op.op_id,
    event: {
      type: "progress",
      ts: Date.now(),
      phase: "queued",
      message: "queued",
      progress: 0,
    },
  }).catch(() => {});
  return op;
}

async function ensureHostBackups({
  host_id,
  account_id,
  skip_backups,
  progressStep,
  shouldCancel,
}: {
  host_id: string;
  account_id: string;
  skip_backups: boolean;
  progressStep: (
    step: string,
    message: string,
    detail?: any,
    progress?: number,
  ) => Promise<void>;
  shouldCancel: () => Promise<boolean>;
}): Promise<void> {
  if (await shouldCancel()) {
    throw new HostOpCanceledError();
  }
  const projects = await loadHostProjects(host_id);
  const assigned = projects.length;
  const provisioned = projects.filter((row) => row.provisioned).length;
  const running = projects.filter((row) =>
    isProjectRunning(row.state?.state ?? null),
  ).length;
  const skippedUnprovisioned = projects.filter(
    (row) => !row.provisioned && !isProjectRunning(row.state?.state ?? null),
  ).length;
  const candidates = projects
    .map((row) => needsBackup(row))
    .filter((row): row is BackupCandidate => !!row);
  if (!candidates.length) {
    if (assigned) {
      await progressStep("backups", "backups not needed", {
        host_id,
        assigned,
        provisioned,
        running,
        skipped_unprovisioned: skippedUnprovisioned,
      });
    }
    return;
  }

  if (skip_backups) {
    await progressStep("backups", "backups skipped", {
      host_id,
      assigned,
      provisioned,
      running,
      skipped_unprovisioned: skippedUnprovisioned,
      total: candidates.length,
      skipped: candidates.length,
    });
    return;
  }

  const statusRow = await loadHostStatus(host_id);
  const status = String(statusRow?.status ?? "");
  if (!["running", "starting", "restarting", "error"].includes(status)) {
    throw new Error("host is not running; use force to skip backups");
  }

  const total = candidates.length;
  let completed = 0;
  let failed = 0;
  let skippedMissingVolume = 0;

  const updateProgress = async () => {
    const done = completed + failed + skippedMissingVolume;
    const progress = total
      ? Math.round((done / total) * BACKUP_PROGRESS_MAX)
      : 0;
    const skippedTotal = skippedUnprovisioned + skippedMissingVolume;
    const skippedNote = skippedTotal ? ` (skipped ${skippedTotal})` : "";
    await progressStep(
      "backups",
      `backups ${done}/${total}${skippedNote}`,
      {
        host_id,
        assigned,
        provisioned,
        running,
        total,
        completed,
        failed,
        skipped_missing_volume: skippedMissingVolume,
        skipped_unprovisioned: skippedUnprovisioned,
      },
      progress,
    );
  };

  await updateProgress();

  const queue = [...candidates];
  let abortError: Error | null = null;
  const worker = async () => {
    while (queue.length && !abortError) {
      if (await shouldCancel()) {
        abortError = new HostOpCanceledError();
        throw abortError;
      }
      const next = queue.shift();
      if (!next) return;
      try {
        const backupOp = await createProjectBackupOp({
          project_id: next.project_id,
          account_id,
        });
        const summary = await waitForDurableLroCompletion({
          op_id: backupOp.op_id,
          scope_type: backupOp.scope_type,
          scope_id: backupOp.scope_id,
          client: conat(),
          timeout_ms: BACKUP_WAIT_MS,
        });
        if (summary.status !== "succeeded") {
          throw new Error(
            summary.error ?? `backup ${summary.status} for ${next.project_id}`,
          );
        }
        completed += 1;
      } catch (err) {
        if (isMissingProjectVolumeError(err)) {
          await markProjectMissingVolume({
            project_id: next.project_id,
            host_id,
          });
          skippedMissingVolume += 1;
          logger.warn("skipping backup due to missing project volume", {
            host_id,
            project_id: next.project_id,
            err: `${err}`,
          });
          continue;
        }
        failed += 1;
        abortError = err as Error;
        throw err;
      } finally {
        await updateProgress();
      }
    }
  };

  const workers = Array.from({ length: Math.min(BACKUP_PARALLEL, total) }, () =>
    worker(),
  );

  await Promise.all(workers);
}

function hostBackupSkipReason(
  row: HostBackupProjectRow,
): "unprovisioned" | "up-to-date" | undefined {
  const state = `${row.state ?? ""}`.trim();
  if (!row.provisioned && !isProjectRunning(state)) {
    return "unprovisioned";
  }
  if (row.needs_backup === false) {
    return "up-to-date";
  }
  if (row.needs_backup === true) {
    return undefined;
  }
  const lastChanged = row.last_changed
    ? new Date(row.last_changed).getTime()
    : row.last_edited
      ? new Date(row.last_edited).getTime()
      : 0;
  const lastBackup = row.last_backup ? new Date(row.last_backup).getTime() : 0;
  if (lastBackup && (!lastChanged || lastChanged <= lastBackup)) {
    return "up-to-date";
  }
  return undefined;
}

function normalizeHostBackupProjectRows(input: any): HostBackupProjectRow[] {
  if (Array.isArray(input?.projects)) {
    return input.projects;
  }
  return [];
}

async function runHostBackupAll({
  host_id,
  account_id,
  input,
  shouldCancel,
  progressStep,
}: {
  host_id: string;
  account_id: string;
  input: any;
  shouldCancel: () => Promise<boolean>;
  progressStep: (
    step: string,
    message: string,
    detail?: any,
    progress?: number,
  ) => Promise<void>;
}): Promise<HostBackupAllResult> {
  const requestedProjects = normalizeHostBackupProjectRows(input);
  const total = requestedProjects.length;
  const parallel = Math.max(1, Math.min(32, Number(input?.parallel ?? 6) || 6));
  const results: HostBackupAllResult["projects"] = [];
  let completed = 0;
  let failed = 0;
  let skipped = 0;

  const currentProgress = () => {
    const done = completed + failed + skipped;
    return total ? Math.round((done / total) * 100) : 100;
  };

  const updateProgress = async (message: string) => {
    await progressStep(
      "backups",
      message,
      {
        host_id,
        total,
        completed,
        failed,
        skipped,
      },
      currentProgress(),
    );
  };

  await updateProgress(
    total
      ? `backup queued for ${total} project${total === 1 ? "" : "s"}`
      : "no assigned projects to backup",
  );

  if (!total) {
    return {
      host_id,
      total,
      backup_total: 0,
      succeeded: 0,
      failed: 0,
      skipped: 0,
      projects: results,
    };
  }

  const statusRow = await loadHostStatus(host_id);
  const status = String(statusRow?.status ?? "");
  if (!["running", "starting", "restarting", "error"].includes(status)) {
    throw new Error("host is not running; start it before backing up projects");
  }

  const queue = [...requestedProjects];
  const worker = async () => {
    while (queue.length > 0) {
      if (await shouldCancel()) {
        throw new HostOpCanceledError();
      }
      const next = queue.shift();
      if (!next) return;
      const project_id = `${next.project_id ?? ""}`.trim();
      if (!project_id) {
        skipped += 1;
        await updateProgress(`backup ${completed + failed + skipped}/${total}`);
        continue;
      }
      const state = `${next.state ?? ""}`.trim();
      const skipReason = hostBackupSkipReason(next);
      if (skipReason) {
        skipped += 1;
        results.push({
          project_id,
          status: "skipped",
          state,
          reason: skipReason,
        });
        await updateProgress(`backup ${completed + failed + skipped}/${total}`);
        continue;
      }

      try {
        await progressStep(
          "backups",
          `backup ${project_id}`,
          {
            host_id,
            project_id,
            state,
            total,
            completed,
            failed,
            skipped,
          },
          currentProgress(),
        );
        const backupOp = await createProjectBackupOp({
          project_id,
          account_id,
        });
        const summary = await waitForDurableLroCompletion({
          op_id: backupOp.op_id,
          scope_type: backupOp.scope_type,
          scope_id: backupOp.scope_id,
          client: conat(),
          timeout_ms: BACKUP_WAIT_MS,
        });
        if (summary.status !== "succeeded") {
          throw new Error(
            summary.error ?? `backup ${summary.status} for ${project_id}`,
          );
        }
        completed += 1;
        results.push({
          project_id,
          status: "succeeded",
          state,
          backup_op_id: backupOp.op_id,
        });
      } catch (err) {
        if (isMissingProjectVolumeError(err)) {
          await markProjectMissingVolume({ project_id, host_id });
          skipped += 1;
          results.push({
            project_id,
            status: "skipped",
            state,
            reason: "missing-volume",
            error: `${err}`,
          });
          logger.warn("skipping backup due to missing project volume", {
            host_id,
            project_id,
            err: `${err}`,
          });
          continue;
        }
        failed += 1;
        results.push({
          project_id,
          status: "failed",
          state,
          error: `${err}`,
        });
      } finally {
        await updateProgress(`backup ${completed + failed + skipped}/${total}`);
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(parallel, total) }, () => worker()),
  );

  return {
    host_id,
    total,
    backup_total: completed + failed,
    succeeded: completed,
    failed,
    skipped,
    projects: results,
  };
}

function opLabel(kind: HostOpKind, input: any): string {
  switch (kind) {
    case "host-start":
      return "Start";
    case "host-stop":
      return "Stop";
    case "host-restart":
      return input?.mode === "hard" ? "Hard restart" : "Restart";
    case "host-drain":
      return input?.force ? "Force drain" : "Drain";
    case "host-backup-all":
      return "Backup host projects";
    case "host-stop-projects":
      return "Stop host projects";
    case "host-restart-projects":
      return "Restart host projects";
    case "host-reconcile-software":
      return "Reconcile";
    case "host-reconcile-runtime-deployments":
      return "Reconcile runtime deployments";
    case "host-rollback-runtime-deployments":
      return "Rollback runtime deployment";
    case "host-upgrade-software":
      return "Upgrade";
    case "host-rollout-managed-components":
      return "Rollout managed components";
    case "host-relocate":
      return "Relocate";
    case "host-deprovision":
      return "Deprovision";
    case "host-delete":
      return "Delete";
    case "host-force-deprovision":
      return "Force deprovision";
    case "host-remove-connector":
      return "Remove connector";
    default:
      return "Host op";
  }
}

function waitConfig(kind: HostOpKind) {
  switch (kind) {
    case "host-start":
      return {
        desired: ["running"],
        failOn: ["error", "off", "stopped", "deprovisioned"],
        message: "waiting for host to be running",
      };
    case "host-stop":
      return {
        desired: ["off", "deprovisioned"],
        failOn: ["error"],
        message: "waiting for host to stop",
      };
    case "host-restart":
      return {
        desired: ["running"],
        failOn: ["error", "deprovisioned"],
        message: "waiting for host to restart",
      };
    case "host-drain":
      return {
        desired: [
          "running",
          "starting",
          "restarting",
          "draining",
          "stopping",
          "off",
          "deprovisioning",
          "deprovisioned",
          "error",
        ],
        failOn: [],
        message: "finalizing host drain",
      };
    case "host-reconcile-software":
      return {
        desired: ["running"],
        failOn: ["error", "off", "deprovisioned"],
        message: "waiting for host to reconnect",
      };
    case "host-stop-projects":
    case "host-restart-projects":
    case "host-backup-all":
      return {
        desired: ["running"],
        failOn: ["error", "off", "deprovisioned"],
        message: "waiting for host to remain running",
      };
    case "host-reconcile-runtime-deployments":
      return {
        desired: ["running"],
        failOn: ["error", "off", "deprovisioned"],
        message: "waiting for host to remain running",
      };
    case "host-deprovision":
      return {
        desired: ["deprovisioned"],
        failOn: ["error"],
        message: "waiting for deprovision",
      };
    case "host-delete":
      return {
        desired: ["deprovisioned"],
        failOn: ["error"],
        allowDeleted: true,
        message: "waiting for host deletion",
      };
    case "host-force-deprovision":
      return {
        desired: ["deprovisioned"],
        failOn: ["error"],
        message: "waiting for force deprovision",
      };
    case "host-remove-connector":
      return {
        desired: ["deprovisioned"],
        failOn: ["error"],
        message: "waiting for connector removal",
      };
    default:
      return {
        desired: ["running"],
        failOn: ["error"],
        message: "waiting for host",
      };
  }
}

function shouldStopTunnel(kind: HostOpKind): boolean {
  return [
    "host-stop",
    "host-deprovision",
    "host-delete",
    "host-force-deprovision",
    "host-remove-connector",
  ].includes(kind);
}

async function markBillingEnforcementDrainComplete({
  host_id,
}: {
  host_id: string;
}) {
  const { rows } = await getPool().query<{ metadata: any }>(
    "SELECT metadata FROM project_hosts WHERE id=$1 AND deleted IS NULL",
    [host_id],
  );
  const metadata = rows[0]?.metadata ?? {};
  await getPool().query(
    `
      UPDATE project_hosts
      SET metadata=$2, ${BUMP_DESIRED_STATE_GENERATION}, updated=NOW()
      WHERE id=$1 AND deleted IS NULL
    `,
    [host_id, billingEnforcementDrainCompleteMetadata(metadata)],
  );
}

async function markBillingEnforcementDrainFailed({
  host_id,
  error,
}: {
  host_id: string;
  error: unknown;
}): Promise<{ status: "failed" | "succeeded"; stopped_at?: string }> {
  const { rows } = await getPool().query<{ metadata: any }>(
    "SELECT metadata FROM project_hosts WHERE id=$1 AND deleted IS NULL",
    [host_id],
  );
  if (!rows[0]) {
    throw new Error(`host ${host_id} not found`);
  }
  const metadata = rows[0].metadata ?? {};
  if (metadata.billing?.enforcement?.final_backup_status === "succeeded") {
    return { status: "succeeded" };
  }
  const next = billingEnforcementDrainFailedMetadata(metadata, error);
  await getPool().query(
    `
      UPDATE project_hosts
      SET metadata=$2, ${BUMP_DESIRED_STATE_GENERATION}, updated=NOW()
      WHERE id=$1 AND deleted IS NULL
    `,
    [host_id, next],
  );
  return { status: "failed", stopped_at: next.billing.enforcement.stopped_at };
}

function billingEnforcementDrainCompleteMetadata(
  metadata: any,
  now: Date = new Date(),
) {
  const billing = metadata.billing ?? {};
  const enforcement = billing.enforcement ?? {};
  const nowIso = now.toISOString();
  const graceUntil =
    typeof enforcement.grace_until === "string" && enforcement.grace_until
      ? enforcement.grace_until
      : new Date(
          now.valueOf() + DEDICATED_HOST_BILLING_DISK_GRACE_HOURS * 3600_000,
        ).toISOString();
  const reason =
    typeof enforcement.reason === "string" && enforcement.reason
      ? enforcement.reason
      : "billing enforcement drain complete";
  return {
    ...metadata,
    desired_state: "stopped",
    billing: {
      ...billing,
      enforcement: {
        ...enforcement,
        state: "stopped_billing_blocked",
        reason,
        stopped_at: enforcement.stopped_at ?? nowIso,
        grace_until: graceUntil,
        deprovision_after: enforcement.deprovision_after ?? graceUntil,
        final_backup_status: "succeeded",
        final_backup_completed_at:
          enforcement.final_backup_completed_at ?? nowIso,
        recovery_actions: enforcement.recovery_actions ?? [
          "add_funds",
          "fix_payment",
          "support_limit_increase",
        ],
      },
      stop_reason: reason,
      stop_requested_at: billing.stop_requested_at ?? nowIso,
    },
  };
}

function billingEnforcementDrainFailedMetadata(
  metadata: any,
  error: unknown,
  now: Date = new Date(),
) {
  const billing = metadata.billing ?? {};
  const enforcement = billing.enforcement ?? {};
  const retainedEnforcement = { ...enforcement };
  delete retainedEnforcement.deprovision_after;
  delete retainedEnforcement.final_backup_completed_at;
  delete retainedEnforcement.grace_until;
  const nowIso = now.toISOString();
  const reason =
    typeof enforcement.reason === "string" && enforcement.reason
      ? enforcement.reason
      : "billing enforcement drain failed";
  return {
    ...metadata,
    desired_state: "stopped",
    billing: {
      ...billing,
      enforcement: {
        ...retainedEnforcement,
        state: "stopped_billing_blocked",
        reason,
        stopped_at: enforcement.stopped_at ?? nowIso,
        final_backup_status: "failed",
        final_backup_failed_at: nowIso,
        final_backup_error: `${error}`,
        recovery_actions: enforcement.recovery_actions ?? [
          "add_funds",
          "fix_payment",
          "support_limit_increase",
        ],
      },
      stop_reason: reason,
      stop_requested_at: billing.stop_requested_at ?? nowIso,
    },
  };
}

function billingEnforcementDrainFailureAdminAlert({
  host_id,
  account_id,
  op_id,
  error,
  stop_error,
  final_backup_status,
  rescue = false,
  stopped_at,
  now = Date.now(),
}: {
  host_id: string;
  account_id: string;
  op_id: string;
  error: unknown;
  stop_error?: unknown;
  final_backup_status: "failed" | "succeeded" | "unknown";
  // This was the rescue drain (spend-maintenance.ts), not the first drain.
  rescue?: boolean;
  stopped_at?: string;
  now?: number;
}) {
  const computeStatus = stop_error
    ? `The compute stop request also failed: ${stop_error}`
    : "The compute stop request succeeded.";
  const keepData =
    "To keep its data, restore the owner's funding or move the projects off the host before then.";
  let failedStatus: string;
  if (rescue) {
    const stoppedAt = Date.parse(`${stopped_at ?? ""}`);
    const deletion = Number.isFinite(stoppedAt)
      ? new Date(
          billingRescueDiskDeletionTime({ stoppedAt, failedAt: now }),
        ).toISOString()
      : undefined;
    failedStatus = [
      "The rescue drain failed. Unmoved project placement and the provider disk were retained for now.",
      deletion
        ? `The disk will be deleted automatically on or after ${deletion} (${BILLING_RESCUE_FALLBACK_MS / 86_400_000} days after the host stopped, and at least ${BILLING_RESCUE_REVIEW_MS / 86_400_000} days after this alert); its projects then restore from their last backup, losing newer changes.`
        : "The host's stop time is unknown, so the disk is kept until an operator decides.",
      keepData,
    ].join(" ");
  } else {
    failedStatus = [
      "Unmoved project placement and the provider disk were retained.",
      `After the ${DEDICATED_HOST_BILLING_DISK_GRACE_HOURS}-hour disk grace period, billing maintenance starts the host once more for a rescue drain (final backups, then moving the projects).`,
      `If that also fails, the disk is deleted ${BILLING_RESCUE_FALLBACK_MS / 86_400_000} days after the host stopped, and at least ${BILLING_RESCUE_REVIEW_MS / 86_400_000} days after that failure's alert.`,
      keepData,
    ].join(" ");
  }
  const recoveryStatus =
    final_backup_status === "succeeded"
      ? "The project drain and final backups completed. Normal backup-backed disk grace remains in effect."
      : final_backup_status === "failed"
        ? failedStatus
        : "The final backup state could not be recorded or confirmed. Inspect project placement and the provider disk immediately.";
  return {
    subject: `Dedicated host billing drain failed (${host_id})`,
    body: [
      "A billing-enforced dedicated-host drain failed.",
      "",
      `Host ID: \`${host_id}\``,
      `Owner account ID: \`${account_id}\``,
      `Drain operation ID: \`${op_id}\``,
      `Drain error: ${error}`,
      "",
      computeStatus,
      `Final backup status: ${final_backup_status}`,
      recoveryStatus,
    ].join("\n"),
    dedupMinutes: 24 * 60,
    dedupBySubject: true,
  };
}

// A billing-blocked host whose projects have no confirmed final backup is
// started once, without a billing session, so the drain below can back up and
// move its projects before its disk is deleted. spend-maintenance.ts requests
// this only for a host that is off (never for one whose billing stop failed).
async function startBillingBlockedHostForRescue({
  account_id,
  host_id,
  helpers,
  deps = {},
}: {
  account_id: string;
  host_id: string;
  helpers?: {
    shouldCancel?: () => Promise<boolean>;
    progressStep?: (
      step: string,
      message: string,
      detail?: any,
      progress?: number,
    ) => Promise<void>;
  };
  deps?: {
    startHost?: typeof startHostInternal;
    waitStatus?: typeof waitForHostStatus;
    waitHeartbeat?: typeof waitForHostHeartbeat;
  };
}): Promise<void> {
  const {
    startHost = startHostInternal,
    waitStatus = waitForHostStatus,
    waitHeartbeat = waitForHostHeartbeat,
  } = deps;
  await helpers?.progressStep?.(
    "starting",
    "starting billing-blocked host to take final backups",
    { host_id },
    5,
  );
  const startedAt = Date.now();
  await startHost({ account_id, id: host_id, billing_rescue: true });
  await waitStatus({
    host_id,
    desired: ["running"],
    failOn: ["error", "off", "deprovisioned"],
    shouldCancel: helpers?.shouldCancel,
    onUpdate: async () => {},
  });
  await waitHeartbeat({
    host_id,
    since: startedAt,
    failOn: ["error", "off", "deprovisioned"],
    shouldCancel: helpers?.shouldCancel,
  });
}

async function runHostAction(
  kind: HostOpKind,
  host_id: string,
  account_id: string,
  input: any,
  helpers?: {
    shouldCancel?: () => Promise<boolean>;
    progressStep?: (
      step: string,
      message: string,
      detail?: any,
      progress?: number,
    ) => Promise<void>;
  },
) {
  switch (kind) {
    case "host-start": {
      let cloudWorkId: string | undefined;
      await startHostInternal({
        account_id,
        id: host_id,
        onWorkQueued: (id) => {
          cloudWorkId = id;
        },
      });
      return { cloudWorkId };
    }
    case "host-stop":
      await stopHostInternal({ account_id, id: host_id });
      return undefined;
    case "host-restart": {
      let cloudWorkId: string | undefined;
      await restartHostInternal({
        account_id,
        id: host_id,
        mode: input?.mode === "hard" ? "hard" : "reboot",
        onWorkQueued: (id) => {
          cloudWorkId = id;
        },
      });
      return { cloudWorkId };
    }
    case "host-drain":
      if (input?.billing_rescue === true) {
        await startBillingBlockedHostForRescue({
          account_id,
          host_id,
          helpers,
        });
      }
      const drain = await drainHostInternal({
        account_id,
        id: host_id,
        dest_host_id: input?.dest_host_id,
        force: !!input?.force,
        allow_offline: !!input?.allow_offline,
        parallel: input?.parallel,
        managed_egress_override:
          input?.managed_egress_override === "admin-host-drain"
            ? "admin-host-drain"
            : undefined,
        shouldCancel: helpers?.shouldCancel,
        onProgress: async (update) => {
          await helpers?.progressStep?.(
            "draining",
            update.message,
            update.detail,
            update.progress,
          );
        },
      });
      if (input?.billing_enforcement === true) {
        await helpers?.progressStep?.(
          "stopping",
          "stopping drained host for billing enforcement",
          { host_id },
          70,
        );
        await markBillingEnforcementDrainComplete({ host_id });
        await stopHostInternal({ account_id, id: host_id });
      }
      return drain;
    case "host-reconcile-software":
      await reconcileHostSoftwareInternal({
        account_id,
        id: host_id,
        force_bootstrap: input?.force_bootstrap === true,
        bootstrap_scope:
          input?.bootstrap_scope === "helpers" ||
          input?.bootstrap_scope === "environment"
            ? input.bootstrap_scope
            : undefined,
      });
      return undefined;
    case "host-deprovision":
    case "host-delete":
      await deleteHostInternal({
        account_id,
        id: host_id,
        keep_record: kind === "host-deprovision",
        // A person's order respects it; an unpaid host is deprovisioned anyway.
        ignore_deletion_protection:
          kind === "host-deprovision" && input?.billing_enforcement === true,
      });
      return undefined;
    case "host-force-deprovision":
      await forceDeprovisionHostInternal({ account_id, id: host_id });
      return undefined;
    case "host-remove-connector":
      await removeSelfHostConnectorInternal({ account_id, id: host_id });
      return undefined;
    default:
      throw new Error(`unsupported host op: ${kind}`);
  }
}

async function handleOp(op: LroSummary): Promise<void> {
  const { op_id } = op;
  const input = op.input ?? {};
  const host_id = op.scope_id ?? input.id;
  const account_id = op.created_by ?? input.account_id;
  const kind = op.kind as HostOpKind;

  if (!HOST_OP_KINDS.includes(kind)) {
    const updated = await updateLro({
      op_id,
      status: "failed",
      error: `unsupported host op kind: ${op.kind}`,
    });
    if (updated) {
      await publishSummary(updated);
    }
    return;
  }

  if (!host_id || !account_id) {
    const updated = await updateLro({
      op_id,
      status: "failed",
      error: `${kind} op missing host or account`,
    });
    if (updated) {
      await publishSummary(updated);
    }
    return;
  }

  const refusal = await hostSoftwareLifecycleOpRefusal({
    kind,
    account_id,
    input,
  });
  if (refusal) {
    const updated = await updateLro({
      op_id,
      status: "failed",
      error: refusal,
    });
    if (updated) {
      await publishSummary(updated);
    }
    return;
  }

  const heartbeat = setInterval(() => {
    touchLro({ op_id, owner_type: OWNER_TYPE, owner_id: WORKER_ID }).catch(
      (err) => logger.debug("host op heartbeat failed", { op_id, err }),
    );
  }, HEARTBEAT_MS);
  heartbeat.unref?.();

  let lastProgressKey: string | null = null;
  // The last non-terminal step, so a failure can still say where the op was.
  let lastActiveProgress:
    | { step: string; message: string; detail?: any; started_at: number }
    | undefined;
  const progressStep = async (
    step: string,
    message: string,
    detail?: any,
    progress?: number,
  ) => {
    if (!TERMINAL_PROGRESS_STEPS.has(step)) {
      // A phase that reports repeatedly while it polls keeps its start time,
      // so step_elapsed_ms is the time in the phase, not since the last write.
      const samePhase =
        lastActiveProgress != null &&
        lastActiveProgress.step === step &&
        (lastActiveProgress.detail?.rollout_phase ?? null) ===
          (detail?.rollout_phase ?? null) &&
        (detail?.rollout_phase != null ||
          lastActiveProgress.message === message);
      lastActiveProgress = {
        step,
        message,
        detail,
        started_at: samePhase ? lastActiveProgress!.started_at : Date.now(),
      };
    }
    let detailKey = "";
    if (detail !== undefined) {
      try {
        detailKey = JSON.stringify(detail);
      } catch {
        detailKey = String(detail);
      }
    }
    const progressKey = `${step}|${message}|${detailKey}|${progress ?? ""}`;
    if (progressKey === lastProgressKey) {
      return;
    }
    lastProgressKey = progressKey;
    logger.info("host op step", { op_id, kind, step, message, detail });
    progressEvent({ op, step, message, detail, progress });
    touchLro({ op_id, owner_type: OWNER_TYPE, owner_id: WORKER_ID }).catch(
      () => {},
    );
    await updateProgressSummary(op, { step, message, detail, progress }).catch(
      () => {},
    );
  };

  const cancelState = {
    lastCheck: 0,
    canceled: false,
  };
  let plannedProjectHostTransition = false;
  let plannedProjectHostTransitionAwaitingReady = false;

  const shouldCancel = async () => {
    if (cancelState.canceled) return true;
    const now = Date.now();
    if (now - cancelState.lastCheck < 2_000) {
      return cancelState.canceled;
    }
    cancelState.lastCheck = now;
    const latest = await getLro(op_id);
    cancelState.canceled = latest?.status === "canceled";
    return cancelState.canceled;
  };

  try {
    const running = await updateLro({
      op_id,
      status: "running",
      error: null,
    });
    if (running) {
      await publishSummary(running);
    }

    const actionLabel = opLabel(kind, input);
    const actionLower = actionLabel.toLowerCase();

    const hostAtStart = await loadHostStatus(host_id);
    if (kind !== "host-relocate" && kind !== "host-force-deprovision") {
      assertHostOpAllowedDuringMaintenance(kind, hostAtStart?.maintenance);
    }

    if (await shouldCancel()) {
      throw new HostOpCanceledError();
    }

    const skipBackups = !!input?.skip_backups;
    // (Nothing can be backed up once the removal has begun: the operation is
    // run again, or another one removes the host.)
    const needsBackupPhase =
      kind === "host-stop" ||
      (kind === "host-deprovision" &&
        !["deprovisioning", "deprovisioned"].includes(hostAtStart?.status));
    if (needsBackupPhase) {
      await ensureHostBackups({
        host_id,
        account_id,
        skip_backups: skipBackups,
        progressStep,
        shouldCancel,
      });
    }

    await progressStep("requesting", `requesting ${actionLower}`, {
      host_id,
      action: actionLower,
    });

    if (kind === "host-upgrade-software") {
      const preUpgradeRow = await loadHostStatus(host_id);
      const knownGoodProjectHostVersion =
        projectHostLastKnownGoodVersion(preUpgradeRow) ??
        projectHostInstalledVersion(preUpgradeRow);
      const requestedProjectHostUpgrade = (input?.targets ?? []).some(
        (target: any) => target?.artifact === "project-host",
      );
      const requestedProjectHostTargetVersion =
        requestedProjectHostUpgradeVersion(input?.targets);
      // A mixed request: note the other artifacts' versions now, so a lost
      // reply can still tell which of them this upgrade changed.
      const previousArtifactVersions =
        requestedProjectHostUpgrade &&
        (input?.targets ?? []).some(
          (target: HostSoftwareUpgradeTarget) =>
            target?.artifact !== "project-host" &&
            target?.artifact !== "bootstrap-environment" &&
            `${target?.version ?? ""}`.trim(),
        )
          ? await observeHostArtifactVersionsInternal(host_id)
          : undefined;
      if (requestedProjectHostUpgrade) {
        await beginPlannedProjectHostRuntimeTransition({
          host_id,
          operation_id: op_id,
          target_version: requestedProjectHostTargetVersion,
          previous_version: knownGoodProjectHostVersion,
          previous_host_session_id:
            `${preUpgradeRow?.metadata?.host_session_id ?? ""}`.trim() ||
            undefined,
          reason: `${input?.rollout_reason ?? "host_software_upgrade"}`,
        });
        plannedProjectHostTransition = true;
      }
      let response;
      let rolloutResponse;
      const phase_timings_ms: Record<string, number> = {};
      const timePhase = async <T>(
        name: string,
        run: () => Promise<T>,
      ): Promise<T> => {
        const started = Date.now();
        try {
          return await run();
        } finally {
          phase_timings_ms[name] =
            (phase_timings_ms[name] ?? 0) + (Date.now() - started);
        }
      };
      const timingSummary = () =>
        Object.keys(phase_timings_ms).length > 0 ? { phase_timings_ms } : {};
      try {
        await progressStep("waiting", "running upgrade", {
          host_id,
          targets: input?.targets,
        });
        response = await timePhase(
          "host_control_upgrade_ms",
          async () =>
            await upgradeHostSoftwareInternal({
              account_id,
              id: host_id,
              targets: input?.targets ?? [],
              base_url: input?.base_url,
              align_runtime_stack: input?.align_runtime_stack,
              record_runtime_deployments:
                input?.record_runtime_deployments !== false,
              onProgress: async (update) => {
                await progressStep("waiting", update.rollout_phase_label, {
                  host_id,
                  targets: input?.targets,
                  ...update,
                  ...timingSummary(),
                });
              },
            }),
        );
        const rolloutComponents = rolloutComponentsForUpgradeResults(
          response.results ?? [],
          {
            targets: input?.targets ?? [],
            alignRuntimeStack: !!input?.align_runtime_stack,
          },
        );
        if (rolloutComponents.length > 0) {
          await progressStep(
            "waiting",
            "rolling out upgraded managed components",
            {
              host_id,
              components: rolloutComponents,
              ...timingSummary(),
            },
          );
          rolloutResponse = await timePhase(
            "managed_component_rollout_ms",
            async () =>
              await rolloutHostManagedComponentsInternal({
                account_id,
                id: host_id,
                components: rolloutComponents,
                base_url: input?.base_url,
                reason: "host_software_upgrade",
                record_runtime_deployments:
                  input?.record_runtime_deployments !== false,
                onProgress: async (update) => {
                  await progressStep("waiting", update.rollout_phase_label, {
                    host_id,
                    components: rolloutComponents,
                    ...update,
                    ...timingSummary(),
                  });
                },
              }),
          );
          plannedProjectHostTransitionAwaitingReady =
            projectHostRestartWasScheduled(rolloutResponse);
        }
      } catch (err) {
        const targetProjectHostVersion =
          `${(response?.results ?? []).find((result: any) => result?.artifact === "project-host")?.version ?? ""}`.trim() ||
          requestedProjectHostTargetVersion;
        if (isProjectHostLocalRollbackError(err)) {
          const automaticRollback = err.automaticRollback;
          const updated = await updateLro({
            op_id,
            status: "failed",
            progress_summary: {
              phase: "done",
              host_id,
              results: response?.results ?? [],
              automatic_rollback: automaticRollback,
              ...timingSummary(),
            },
            result: {
              host_id,
              ...(response ? response : {}),
              automatic_rollback: automaticRollback,
              ...timingSummary(),
            },
            error: `project-host upgrade failed and was automatically rolled back locally: ${err.message}`,
          });
          if (updated) {
            await publishSummary(updated);
          }
          await progressStep(
            "done",
            "project-host upgrade failed; host-agent completed automatic rollback",
            {
              host_id,
              automatic_rollback: automaticRollback,
              ...timingSummary(),
            },
          );
          return;
        }
        if (
          requestedProjectHostUpgrade &&
          (targetProjectHostVersion || knownGoodProjectHostVersion)
        ) {
          await progressStep(
            "waiting",
            "project-host upgrade reported drift; confirming host convergence before rollback",
            {
              host_id,
              target_version: targetProjectHostVersion,
              previous_version: knownGoodProjectHostVersion,
            },
          );
          const convergedVersion = await timePhase(
            "project_host_convergence_ms",
            async () =>
              await waitForCompletedProjectHostUpgrade({
                host_id,
                targetVersion: targetProjectHostVersion,
                previousVersion: knownGoodProjectHostVersion,
                previousSessionId:
                  `${preUpgradeRow?.metadata?.host_session_id ?? ""}`.trim() ||
                  undefined,
              }),
          );
          if (
            convergedVersion &&
            (!targetProjectHostVersion ||
              convergedVersion === targetProjectHostVersion)
          ) {
            logger.info(
              "host upgrade: suppressing stale project-host rollback after observed convergence",
              {
                host_id,
                target_version: targetProjectHostVersion || convergedVersion,
                err: `${err}`,
              },
            );
            // The lost reply skipped checking the other requested artifacts
            // and recording the host's desired versions (if requested).
            const { unconfirmed: unconfirmedTargets } =
              await recordConvergedProjectHostUpgradeInternal({
                account_id,
                host_id,
                version: convergedVersion,
                targets: input?.targets ?? [],
                align_runtime_stack: input?.align_runtime_stack,
                previous_versions: previousArtifactVersions,
                record: input?.record_runtime_deployments !== false,
              });
            const unconfirmedError = unconfirmedTargets.length
              ? `project-host ${convergedVersion} is running after the upgrade lost its reply, but these requested artifacts are not confirmed on the host: ${unconfirmedTargets
                  .map(
                    (t) => `${t.artifact}${t.version ? `=${t.version}` : ""}`,
                  )
                  .join(", ")}`
              : null;
            const recoveryComponents =
              delayedProjectHostConvergenceRolloutComponents({
                targets: input?.targets ?? [],
                alignRuntimeStack: !!input?.align_runtime_stack,
              });
            if (recoveryComponents.length > 0) {
              await progressStep(
                "waiting",
                "project-host converged; aligning remaining managed components",
                {
                  host_id,
                  components: recoveryComponents,
                  target_version: convergedVersion,
                  ...timingSummary(),
                },
              );
              rolloutResponse = await timePhase(
                "managed_component_recovery_rollout_ms",
                async () =>
                  await rolloutHostManagedComponentsInternal({
                    account_id,
                    id: host_id,
                    components: recoveryComponents,
                    desired_version: convergedVersion,
                    base_url: input?.base_url,
                    reason: "host_software_upgrade_recovered_after_convergence",
                    record_runtime_deployments:
                      input?.record_runtime_deployments !== false,
                    onProgress: async (update) => {
                      await progressStep(
                        "waiting",
                        update.rollout_phase_label,
                        {
                          host_id,
                          components: recoveryComponents,
                          ...update,
                          ...timingSummary(),
                        },
                      );
                    },
                  }),
              );
            }
            const updated = await updateLro({
              op_id,
              status: unconfirmedError ? "failed" : "succeeded",
              progress_summary: {
                phase: "done",
                host_id,
                results: response?.results ?? [],
                recovered_after_convergence_delay: true,
                ...(unconfirmedTargets.length
                  ? { unconfirmed_targets: unconfirmedTargets }
                  : {}),
                ...(rolloutResponse
                  ? { managed_component_rollout: rolloutResponse.results ?? [] }
                  : {}),
                ...timingSummary(),
              },
              result: {
                host_id,
                ...(response ? response : {}),
                recovered_after_convergence_delay: true,
                ...(unconfirmedTargets.length
                  ? { unconfirmed_targets: unconfirmedTargets }
                  : {}),
                ...(rolloutResponse
                  ? { managed_component_rollout: rolloutResponse.results ?? [] }
                  : {}),
                ...timingSummary(),
              },
              error: unconfirmedError,
            });
            if (updated) {
              await publishSummary(updated);
            }
            await progressStep(
              "done",
              unconfirmedError
                ? "project-host converged; other requested artifacts unconfirmed"
                : "upgrade complete after delayed project-host convergence",
              {
                host_id,
                target_version: targetProjectHostVersion || convergedVersion,
                results: response?.results ?? [],
                ...timingSummary(),
              },
            );
            return;
          }
        }
        if (requestedProjectHostUpgrade && knownGoodProjectHostVersion) {
          const currentRow = await loadHostStatus(host_id);
          const rollbackSuppressionReason = redundantProjectHostRollbackReason({
            row: currentRow,
            rollbackVersion: knownGoodProjectHostVersion,
          });
          if (rollbackSuppressionReason) {
            const automaticRollback = {
              attempted: false,
              suppressed: true,
              reason: rollbackSuppressionReason,
              version: knownGoodProjectHostVersion,
            };
            logger.warn(
              "host upgrade: suppressing redundant project-host rollback",
              {
                host_id,
                target_version: targetProjectHostVersion,
                rollback_version: knownGoodProjectHostVersion,
                reason: rollbackSuppressionReason,
                err: `${err}`,
              },
            );
            const updated = await updateLro({
              op_id,
              status: "failed",
              progress_summary: {
                phase: "done",
                host_id,
                results: response?.results ?? [],
                automatic_rollback: automaticRollback,
                ...timingSummary(),
              },
              result: {
                host_id,
                ...(response ? response : {}),
                automatic_rollback: automaticRollback,
                ...timingSummary(),
              },
              error: `project-host upgrade failed but rollback was suppressed because the host already runs ${knownGoodProjectHostVersion}: ${err instanceof Error ? err.message : err}`,
            });
            if (updated) {
              await publishSummary(updated);
            }
            await progressStep(
              "done",
              "project-host upgrade failed; redundant rollback suppressed",
              {
                host_id,
                target_version: targetProjectHostVersion,
                rollback_version: knownGoodProjectHostVersion,
                automatic_rollback: automaticRollback,
                ...timingSummary(),
              },
            );
            return;
          }
          try {
            await progressStep(
              "waiting",
              "project-host upgrade failed; attempting automatic rollback",
              {
                host_id,
                rollback_version: knownGoodProjectHostVersion,
              },
            );
            const rollbackStartedAt = Date.now();
            const automaticRollback = await timePhase(
              "automatic_rollback_ms",
              async () =>
                await rollbackProjectHostOverSshInternal({
                  account_id,
                  id: host_id,
                  version: knownGoodProjectHostVersion,
                  reason: "automatic_project_host_upgrade_rollback",
                }),
            );
            await timePhase(
              "post_rollback_heartbeat_wait_ms",
              async () =>
                await waitForHostHeartbeat({
                  host_id,
                  since: rollbackStartedAt,
                }),
            );
            const updated = await updateLro({
              op_id,
              status: "failed",
              progress_summary: {
                phase: "done",
                host_id,
                results: response?.results ?? [],
                automatic_rollback: automaticRollback,
                ...timingSummary(),
              },
              result: {
                host_id,
                ...(response ? response : {}),
                automatic_rollback: automaticRollback,
                ...timingSummary(),
              },
              error: `project-host upgrade failed and was automatically rolled back: ${err instanceof Error ? err.message : err}`,
            });
            if (updated) {
              await publishSummary(updated);
            }
            await progressStep(
              "done",
              "project-host upgrade failed; automatic rollback completed",
              {
                host_id,
                automatic_rollback: automaticRollback,
                ...timingSummary(),
              },
            );
            return;
          } catch (rollbackErr) {
            logger.error(
              "host upgrade: automatic project-host rollback failed",
              {
                host_id,
                rollback_version: knownGoodProjectHostVersion,
                err: `${rollbackErr}`,
              },
            );
            throw new Error(
              `project-host upgrade failed (${err instanceof Error ? err.message : err}); automatic rollback also failed (${rollbackErr instanceof Error ? rollbackErr.message : rollbackErr})`,
            );
          }
        }
        if (!requestedProjectHostUpgrade && !response) {
          logger.warn(
            "host upgrade: host-control upgrade failed before host-side response",
            {
              host_id,
              targets: input?.targets ?? [],
              err: `${err}`,
              ...timingSummary(),
            },
          );
          throw err;
        }
        logger.warn(
          "host upgrade: managed component rollout failed; retry via ssh reconcile",
          {
            host_id,
            components: rolloutComponentsForUpgradeResults(
              response?.results ?? [],
              {
                targets: input?.targets ?? [],
                alignRuntimeStack: !!input?.align_runtime_stack,
              },
            ),
            err: `${err}`,
            ...timingSummary(),
          },
        );
        await progressStep(
          "waiting",
          "managed rollout failed; attempting ssh reconcile",
          {
            host_id,
            components: rolloutComponentsForUpgradeResults(
              response?.results ?? [],
              {
                targets: input?.targets ?? [],
                alignRuntimeStack: !!input?.align_runtime_stack,
              },
            ),
            ...timingSummary(),
          },
        );
        await timePhase(
          "ssh_reconcile_ms",
          async () =>
            await reconcileHostSoftwareInternal({ account_id, id: host_id }),
        );
        const row = await loadHostStatus(host_id);
        const baselineSeen = row?.last_seen
          ? new Date(row.last_seen as any).getTime()
          : 0;
        await timePhase(
          "post_reconcile_heartbeat_wait_ms",
          async () =>
            await waitForHostHeartbeat({
              host_id,
              since: baselineSeen,
            }),
        );
      }
      const updated = await updateLro({
        op_id,
        status: "succeeded",
        progress_summary: {
          phase: "done",
          host_id,
          results: response?.results ?? [],
          ...(rolloutResponse
            ? { managed_component_rollout: rolloutResponse.results ?? [] }
            : {}),
          ...timingSummary(),
        },
        result: {
          host_id,
          ...(response ? response : {}),
          ...(rolloutResponse
            ? { managed_component_rollout: rolloutResponse.results ?? [] }
            : {}),
          ...timingSummary(),
        },
        error: null,
      });
      if (updated) {
        await publishSummary(updated);
      }
      await progressStep("done", "upgrade complete", {
        host_id,
        results: response?.results ?? [],
        ...(rolloutResponse
          ? { managed_component_rollout: rolloutResponse.results ?? [] }
          : {}),
        ...timingSummary(),
      });
      return;
    }

    if (kind === "host-rollout-managed-components") {
      await progressStep("waiting", "rolling out managed components", {
        host_id,
        components: input?.components ?? [],
      });
      const response = await rolloutHostManagedComponentsInternal({
        account_id,
        id: host_id,
        components: input?.components ?? [],
        desired_version: input?.desired_version,
        base_url: input?.base_url,
        reason: input?.reason,
        record_runtime_deployments: input?.record_runtime_deployments !== false,
        onProgress: async (update) => {
          await progressStep("waiting", update.rollout_phase_label, {
            host_id,
            components: input?.components ?? [],
            ...update,
          });
        },
      });
      const updated = await updateLro({
        op_id,
        status: "succeeded",
        progress_summary: {
          phase: "done",
          host_id,
          components: input?.components ?? [],
          results: response.results ?? [],
        },
        result: { host_id, ...response },
        error: null,
      });
      if (updated) {
        await publishSummary(updated);
      }
      await progressStep("done", "managed component rollout complete", {
        host_id,
        components: input?.components ?? [],
        results: response.results ?? [],
      });
      return;
    }

    if (kind === "host-reconcile-software") {
      const reconcileStartedAt = Date.now();
      await progressStep("waiting", "running reconcile", {
        host_id,
      });
      await reconcileHostSoftwareInternal({
        account_id,
        id: host_id,
        force_bootstrap: input?.force_bootstrap === true,
        bootstrap_scope:
          input?.bootstrap_scope === "helpers" ||
          input?.bootstrap_scope === "environment"
            ? input.bootstrap_scope
            : undefined,
      });
      await progressStep("waiting", "waiting for host to return", {
        host_id,
      });
      await waitForHostHeartbeat({
        host_id,
        since: reconcileStartedAt,
      });
      const updated = await updateLro({
        op_id,
        status: "succeeded",
        progress_summary: {
          phase: "done",
          host_id,
          action: "reconcile",
        },
        result: { host_id, action: "reconcile" },
        error: null,
      });
      if (updated) {
        await publishSummary(updated);
      }
      await progressStep("done", "reconcile complete", {
        host_id,
      });
      return;
    }

    if (kind === "host-relocate") {
      const result = await runHostRelocation({
        op_id,
        host_id,
        account_id,
        input,
        progressStep,
        shouldCancel,
      });
      const updated = await updateLro({
        op_id,
        status: "succeeded",
        progress_summary: {
          phase: "done",
          host_id,
          window_ms: result.window_ms,
          expected_window_ms: result.expected_window_ms,
        },
        result: { host_id, ...result },
        error: null,
      });
      if (updated) {
        await publishSummary(updated);
      }
      await progressStep("done", "relocation complete", {
        host_id,
        ...result,
      });
      return;
    }

    if (kind === "host-public-route") {
      // "preparing" is stored before the first change of a route. If this
      // operation stored it, then an earlier run may have changed something,
      // which must be finished. One of another operation says nothing.
      const route = (await loadHostStatus(host_id))?.metadata?.public_route;
      if (route?.status !== "preparing" || route.op_id !== op_id) {
        await assertHostOpStillAllowed({
          kind: "host-public-route",
          account_id,
          id: host_id,
        });
      }
      await progressStep("waiting", "preparing public route migration", {
        host_id,
        mode: input?.mode,
      });
      const result = await migrateHostPublicRouteInternal({
        id: host_id,
        mode: input?.mode,
        op_id,
        onProgress: async (update) => {
          await progressStep(
            update.phase,
            update.message,
            { host_id, mode: input?.mode, ...(update.detail ?? {}) },
            update.progress,
          );
        },
      });
      const updated = await updateLro({
        op_id,
        status: "succeeded",
        progress_summary: {
          phase: "done",
          host_id,
          mode: input?.mode,
        },
        result,
        error: null,
      });
      if (updated) {
        await publishSummary(updated);
      }
      return;
    }

    if (kind === "host-reconcile-runtime-deployments") {
      await progressStep("waiting", "reconciling runtime deployments", {
        host_id,
        components: input?.components ?? [],
      });
      const response = await reconcileHostRuntimeDeploymentsInternal({
        account_id,
        id: host_id,
        components: input?.components ?? [],
        reason: input?.reason,
        onProgress: async (update) => {
          await progressStep("waiting", update.rollout_phase_label, {
            host_id,
            components: input?.components ?? [],
            ...update,
          });
        },
      });
      const updated = await updateLro({
        op_id,
        status: "succeeded",
        progress_summary: {
          phase: "done",
          host_id,
          reconciled_components: response.reconciled_components,
        },
        result: response,
        error: null,
      });
      if (updated) {
        await publishSummary(updated);
      }
      await progressStep("done", "runtime deployment reconcile complete", {
        host_id,
        reconciled_components: response.reconciled_components,
        decisions: response.decisions,
      });
      return;
    }

    if (kind === "host-rollback-runtime-deployments") {
      await progressStep("waiting", "rolling back runtime deployment target", {
        host_id,
        target_type: input?.target_type,
        target: input?.target,
        version: input?.version,
        last_known_good: !!input?.last_known_good,
      });
      const response = await rollbackHostRuntimeDeploymentsInternal({
        account_id,
        id: host_id,
        target_type: input?.target_type,
        target: input?.target,
        version: input?.version,
        last_known_good: !!input?.last_known_good,
        reason: input?.reason,
      });
      const updated = await updateLro({
        op_id,
        status: "succeeded",
        progress_summary: {
          phase: "done",
          host_id,
          target_type: response.target_type,
          target: response.target,
          rollback_version: response.rollback_version,
        },
        result: response,
        error: null,
      });
      if (updated) {
        await publishSummary(updated);
      }
      await progressStep("done", "runtime deployment rollback complete", {
        host_id,
        target_type: response.target_type,
        target: response.target,
        rollback_version: response.rollback_version,
      });
      return;
    }

    if (kind === "host-backup-all") {
      const response = await runHostBackupAll({
        host_id,
        account_id,
        input,
        shouldCancel,
        progressStep,
      });
      const updated = await updateLro({
        op_id,
        status: response.failed > 0 ? "failed" : "succeeded",
        progress_summary: {
          phase: "done",
          host_id,
          total: response.total,
          backup_total: response.backup_total,
          succeeded: response.succeeded,
          failed: response.failed,
          skipped: response.skipped,
        },
        result: response,
        error:
          response.failed > 0
            ? `${response.failed} project backup(s) failed`
            : null,
      });
      if (updated) {
        await publishSummary(updated);
      }
      await progressStep(
        "done",
        `backup complete: ${response.succeeded} succeeded, ${response.failed} failed, ${response.skipped} skipped`,
        response,
      );
      return;
    }

    if (kind === "host-stop-projects" || kind === "host-restart-projects") {
      const action = kind === "host-stop-projects" ? "stop" : "restart";
      const response = await runHostProjectsAction({
        action,
        host_id,
        input,
        shouldCancel,
        progressStep,
      });
      const updated = await updateLro({
        op_id,
        status: response.failed > 0 ? "failed" : "succeeded",
        progress_summary: {
          phase: "done",
          host_id,
          action,
          total: response.total,
          succeeded: response.succeeded,
          failed: response.failed,
          skipped: response.skipped,
        },
        result: response,
        error:
          response.failed > 0
            ? `${response.failed} project action(s) failed`
            : null,
      });
      if (updated) {
        await publishSummary(updated);
      }
      await progressStep(
        "done",
        `${action} complete: ${response.succeeded} succeeded, ${response.failed} failed, ${response.skipped} skipped`,
        response,
      );
      return;
    }

    if (await shouldCancel()) {
      throw new HostOpCanceledError();
    }

    const beforeAction =
      kind === "host-start" || kind === "host-restart"
        ? await loadHostStatus(host_id)
        : undefined;
    const bootstrapFailureSince =
      kind === "host-start" || kind === "host-restart" ? Date.now() : undefined;
    const readinessAttempt = hostReadinessAttempt(
      kind,
      input,
      beforeAction,
      bootstrapFailureSince ?? Date.now(),
    );
    const actionResult = await runHostAction(kind, host_id, account_id, input, {
      shouldCancel,
      progressStep,
    });
    if (readinessAttempt) {
      readinessAttempt.workId = (
        actionResult as { cloudWorkId?: string }
      )?.cloudWorkId;
    }

    const wait = waitConfig(kind);
    await progressStep("waiting", wait.message, { host_id });
    const final = await waitForHostStatus({
      host_id,
      desired: wait.desired,
      failOn: wait.failOn,
      allowDeleted: wait.allowDeleted,
      shouldCancel,
      bootstrapFailureSince,
      readinessAttempt,
      onUpdate: async (status, metadata) => {
        logger.debug("host op status update", {
          op_id,
          kind,
          host_id,
          status,
          last_action_status: metadata?.last_action_status,
        });
      },
    });

    const updated = await updateLro({
      op_id,
      status: "succeeded",
      progress_summary: {
        phase: "done",
        host_id,
        status: final.status,
      },
      result:
        kind === "host-drain"
          ? { host_id, status: final.status, drain: actionResult }
          : { host_id, status: final.status },
      error: null,
    });
    if (updated) {
      await publishSummary(updated);
    }
    if (shouldStopTunnel(kind)) {
      stopSelfHostReverseTunnel(host_id);
    }
    await progressStep("done", `${actionLower} complete`, {
      host_id,
      status: final.status,
      ...(kind === "host-drain" ? { drain: actionResult } : {}),
    });
  } catch (err) {
    // Taken before any cleanup below reports its own progress (for example
    // stopping a host after a failed billing drain).
    const failedDuring = failedDuringProgress(lastActiveProgress);
    const canceled =
      err instanceof HostOpCanceledError ||
      (typeof err === "object" &&
        err !== null &&
        (err as { code?: string }).code === "host-op-canceled");
    if (kind === "host-drain" && input?.billing_enforcement === true) {
      let finalBackupStatus: "failed" | "succeeded" | "unknown" = "unknown";
      let stoppedAt: string | undefined;
      try {
        const marked = await markBillingEnforcementDrainFailed({
          host_id,
          error: err,
        });
        finalBackupStatus = marked.status;
        stoppedAt = marked.stopped_at;
      } catch (metadataErr) {
        logger.error(
          "failed to record billing-enforcement drain failure before stopping host",
          {
            op_id,
            host_id,
            err: `${metadataErr}`,
          },
        );
      }
      let stopError: unknown;
      try {
        await progressStep(
          "stopping",
          "stopping host after failed billing-enforcement drain; preserving disk and project placement",
          { host_id, error: `${err}` },
          90,
        );
        await stopHostInternal({ account_id, id: host_id });
      } catch (stopErr) {
        stopError = stopErr;
        logger.error(
          "failed to stop host after billing-enforcement drain failure",
          {
            op_id,
            host_id,
            err: `${stopErr}`,
          },
        );
      }
      await adminAlert(
        billingEnforcementDrainFailureAdminAlert({
          host_id,
          account_id,
          op_id,
          error: err,
          stop_error: stopError,
          final_backup_status: finalBackupStatus,
          rescue: input?.billing_rescue === true,
          stopped_at: stoppedAt,
        }),
      );
    }
    if (canceled) {
      logger.info("host op canceled", { op_id, kind });
      const updated = await updateLro({
        op_id,
        status: "canceled",
        error: `${err}`,
      });
      if (updated) {
        await publishSummary(updated);
      }
      await progressStep("canceled", "operation canceled", {
        host_id,
      });
    } else {
      logger.warn("host op failed", { op_id, kind, err: `${err}` });
      // Acknowledged recovery is not a verified reboot. Preserve that distinction
      // in the durable result without changing the host's actual status.
      const unverified = err instanceof HostReadinessUnverifiedError;
      // The failed status and the final summary (with where it failed) go
      // in one write, so no published failed snapshot lacks failed_during.
      const updated = await updateLro({
        op_id,
        status: "failed",
        error: `${err}`,
        ...(unverified ? { result: { host_id, ...err.result } } : {}),
        progress_summary: unverified
          ? {
              phase: "readiness-unverified",
              host_id,
              ...(failedDuring ? { failed_during: failedDuring } : {}),
            }
          : {
              phase: "done",
              message: "operation failed",
              progress: 100,
              host_id,
              error: `${err}`,
              ...(failedDuring ? { failed_during: failedDuring } : {}),
            },
      });
      if (updated) {
        await publishSummary(updated);
      }
      await progressStep(
        unverified ? "readiness-unverified" : "done",
        unverified ? err.message : "operation failed",
        {
          host_id,
          error: `${err}`,
          ...(failedDuring ? { failed_during: failedDuring } : {}),
          ...(unverified ? err.result : {}),
        },
        100,
      );
    }
  } finally {
    if (
      plannedProjectHostTransition &&
      !plannedProjectHostTransitionAwaitingReady
    ) {
      await endPlannedProjectHostRuntimeTransition({
        host_id,
        operation_id: op_id,
      }).catch((err) =>
        logger.warn("failed to clear planned project-host transition", {
          host_id,
          op_id,
          err: `${err}`,
        }),
      );
    }
    clearInterval(heartbeat);
  }
}

export function startHostLroWorker({
  intervalMs = TICK_MS,
  maxParallel,
}: {
  intervalMs?: number;
  maxParallel?: number;
} = {}) {
  if (running) return () => undefined;
  running = true;
  logger.info("starting host ops LRO worker", {
    worker_id: WORKER_ID,
    max_parallel: maxParallel ?? "dynamic",
  });

  const tick = async () => {
    let effectiveMaxParallel = maxParallel;
    if (effectiveMaxParallel == null) {
      try {
        const { value } = await getEffectiveParallelOpsLimit({
          worker_kind: "host-ops",
          default_limit: DEFAULT_MAX_PARALLEL,
        });
        effectiveMaxParallel = value;
      } catch (err) {
        logger.warn("host op limit lookup failed", { err });
        return;
      }
    }
    if (inFlight >= effectiveMaxParallel) return;
    for (const kind of HOST_OP_KINDS) {
      if (inFlight >= effectiveMaxParallel) break;
      let ops: LroSummary[] = [];
      try {
        ops = await claimLroOps({
          kind,
          owner_type: OWNER_TYPE,
          owner_id: WORKER_ID,
          limit: Math.max(1, effectiveMaxParallel - inFlight),
          lease_ms: LEASE_MS,
        });
      } catch (err) {
        logger.warn("host op claim failed", { kind, err });
        continue;
      }
      for (const claimed of ops) {
        inFlight += 1;
        void handleOp(claimed)
          .catch(async (err) => {
            logger.warn("host op handler failed", {
              op_id: claimed.op_id,
              kind: claimed.kind,
              err,
            });
            const updated = await updateLro({
              op_id: claimed.op_id,
              status: "failed",
              error: `${err}`,
            });
            if (updated) {
              await publishSummary(updated);
            }
          })
          .catch((err) => {
            logger.warn("unable to store host op failure", {
              op_id: claimed.op_id,
              kind: claimed.kind,
              err: `${err}`,
            });
          })
          .finally(() => {
            inFlight = Math.max(0, inFlight - 1);
          });
      }
    }
  };

  const timer = setInterval(() => {
    void tick();
  }, intervalMs);
  timer.unref?.();

  void tick();

  return () => {
    running = false;
    clearInterval(timer);
  };
}

// A relocation holds the host's lease: everything else that changes the
// host waits for it (force-deprovision stays available to admins).
function assertHostOpAllowedDuringMaintenance(kind: string, maintenance: any) {
  if (kind === "host-relocate" || kind === "host-force-deprovision") return;
  if (hostLifecycleFenced(maintenance)) {
    throw Object.assign(
      new Error(
        "this host is being relocated or is in a maintenance window; try again when it is over",
      ),
      { code: "host_maintenance_in_progress" },
    );
  }
}

export const __test__ = {
  assertHostOpAllowedDuringMaintenance,
  waitForCloudWorkFinished,
  loadHostActionCompletion,
  hostReadinessAttempt,
  hostApplicationReady,
  currentBootstrapFailure,
  completedProjectHostUpgradeVersion,
  requestedProjectHostUpgradeVersion,
  projectHostRestartWasScheduled,
  delayedProjectHostConvergenceRolloutComponents,
  redundantProjectHostRollbackReason,
  waitForHostStatus,
  waitForHostHeartbeat,
  startBillingBlockedHostForRescue,
  billingEnforcementDrainCompleteMetadata,
  billingEnforcementDrainFailedMetadata,
  billingEnforcementDrainFailureAdminAlert,
};
