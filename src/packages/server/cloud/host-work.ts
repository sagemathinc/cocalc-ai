import { assertHostProviderNotTurnedOff } from "./project-host-provider-offered";
import getLogger from "@cocalc/backend/logger";
import { AsyncLocalStorage } from "node:async_hooks";
import getPool, { type PoolClient } from "@cocalc/database/pool";
import {
  intentSuperseded,
  recoverHostToRunning,
} from "@cocalc/server/hosts/desired-state";
import {
  metadataPatch,
  metadataPatchAssignment,
} from "@cocalc/server/hosts/metadata-patch";
import { clearProjectHostRuntimeDeployments } from "@cocalc/database/postgres/project-host-runtime-deployments";
import { deleteHostDns, ensureHostDns, hasDns } from "./dns";
import { releaseHostContentDns, syncHostContentDns } from "./host-content-dns";
import {
  deleteCloudflareTunnel,
  hasCloudflareTunnel,
  ensureCloudflareTunnelForHost,
} from "./cloudflare-tunnel";
import {
  enqueueCloudVmFollowUpWork,
  enqueueCloudVmWork,
  enqueueCloudVmWorkOnce,
  logCloudVmEvent,
} from "./db";
import { buildHostSpec, provisionIfNeeded } from "./host-util";
import type { CloudVmWorkHandlers } from "./worker";
import type {
  HostFundingMode,
  HostMachine,
  HostPricingModel,
  HostSpotRecoveryPolicy,
  HostSpotRecoveryState,
} from "@cocalc/conat/hub/api/hosts";
import { buildCloudInitStartupScript, handleBootstrap } from "./bootstrap-host";
import { resolveLaunchpadBootstrapUrl } from "@cocalc/server/launchpad/bootstrap-url";
import { bumpReconcile, DEFAULT_INTERVALS } from "./reconcile";
import { normalizeProviderId, type ProviderId } from "@cocalc/cloud";
import { getProviderContext } from "./provider-context";
import { hostLifecycleFenced } from "@cocalc/server/hosts/maintenance";
import {
  computeSpotRetryDelayMs,
  desiredPricingModel,
  effectivePricingModel,
  isSpotRecoveryManagedHost,
  maxStandardRuntimeMs,
  shouldAutoRestoreInterruptedSpotHost,
  spotProbeIntervalMs,
  spotRecoveryPolicy,
  spotStandardHoldIsActive,
  standardFallbackProbeNotBeforeMs,
  spotRecoveryState,
  spotRetryWindowMs,
} from "./spot-restore";
import {
  resolveGcpManagedHostInternalUrl,
  resolveProjectHostRouteMode,
} from "./internal-network";
import {
  createProjectHostBootstrapToken,
  revokeProjectHostTokensForHost,
  restoreProjectHostTokensForRestart,
} from "@cocalc/server/project-host/bootstrap-token";
import { getServerSettings } from "@cocalc/database/settings/server-settings";
import { getRoutedHostControlClient } from "@cocalc/server/project-host/client";
import { maybeAutoGrowHostDiskForReservationFailure } from "@cocalc/server/project-host/auto-grow";
import { computeHostOperationalAvailability } from "@cocalc/server/conat/api/hosts-normalization";
import { enqueueRootfsPrepullForHost } from "./rootfs-prepull";
import { removeHostSshKnownHostAlias } from "./host-ssh-known-hosts";
import {
  enqueueHostDnsReconciliation,
  handleHostDnsReconciliationWork,
} from "./host-dns-reconciliation";
import {
  activeHostPublicRouteMode,
  desiredHostPublicRouteMode,
  ensureDirectCloudflareIngressForHost,
  hostPublicRouteMigrationInProgress,
  migrateHostPublicRouteInternal,
} from "./public-route";
import adminAlert from "@cocalc/server/messages/admin-alert";
import {
  allowedRecoveryFamilies,
  alternateMachineTypes,
  buildFallbackLadder,
  classifyStartFailure,
  customMachineVcpus,
  exhaustedLadderRetryDelayMs,
  machineShape,
  MAX_TRANSIENT_RETRIES_PER_OPTION,
  rungFitsQuota,
  rungKey,
  transientRetriesFor,
  type GcpMachineTypeEntry,
  type LadderRung,
} from "./fallback-ladder";
import {
  injectedStartFault,
  loadGcpCatalogPrices,
  loadGcpZoneMachineTypes,
} from "./fallback-ladder-runtime";
import {
  SPOT_RETURN_QUIET_MINUTES,
  spotReturnDecision,
} from "./spot-return-timing";

const logger = getLogger("server:cloud:host-work");
const pool = () => getPool();
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const HOST_READY_VERIFY_DELAY_MS = 10_000;
const HOST_READY_VERIFY_DEADLINE_MS = 10 * 60 * 1000;
const HOST_READY_SPOT_STABLE_MS = 2 * 60 * 1000;
const HOST_READY_HEARTBEAT_FRESH_MS = 45_000;
const SPOT_PROBE_STABLE_MS = 5 * 60 * 1000;
const HOST_SHUTDOWN_PROVIDER_WAIT_MS = 90_000;
const HOST_SHUTDOWN_PROVIDER_POLL_MS = 5_000;
const HOST_ROOTFS_PREPULL_RPC_TIMEOUT_MS = 30 * 60 * 1000;
const MIN_SPOT_RECOVERY_IDLE_HISTORY_MS = 5 * 60 * 1000;
const SPOT_RETURN_PROBE_REUSE_MS = 90 * 60 * 1000;

type ProviderReadyObservation = {
  mapped_status?: "running" | "starting" | "off" | "stopped" | "error";
  provider_status?: string;
  instance_missing?: boolean;
  public_ip?: string;
  private_ip?: string;
  internal_hostname?: string;
};

function splitCsv(value: unknown): string[] {
  return `${value ?? ""}`
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function normalizeRootfsArch(value: unknown): "amd64" | "arm64" | undefined {
  const raw = `${value ?? ""}`.trim().toLowerCase();
  if (raw === "amd64" || raw === "x86_64" || raw === "x64") return "amd64";
  if (raw === "arm64" || raw === "aarch64") return "arm64";
  return undefined;
}

function hostRootfsArch(row: any): "amd64" | "arm64" {
  return (
    normalizeRootfsArch(row?.metadata?.runtime?.metadata?.arch) ??
    normalizeRootfsArch(row?.metadata?.runtime?.metadata?.architecture) ??
    normalizeRootfsArch(row?.metadata?.machine?.metadata?.arch) ??
    normalizeRootfsArch(row?.metadata?.machine?.metadata?.architecture) ??
    normalizeRootfsArch(row?.metadata?.machine?.metadata?.cpu_arch) ??
    "amd64"
  );
}

async function listPrepullRootfsImages(row: any): Promise<string[]> {
  const settings = await getServerSettings();
  const images = new Set<string>();

  for (const image of [
    `${(settings as any).project_rootfs_default_image ?? ""}`.trim(),
    `${(settings as any).project_rootfs_default_image_gpu ?? ""}`.trim(),
    ...splitCsv((settings as any).project_rootfs_prepull_images),
  ]) {
    if (image) images.add(image);
  }

  const arch = hostRootfsArch(row);
  const { rows } = await pool().query<{ runtime_image: string }>(
    `
      WITH candidates AS (
        SELECT
          image_id,
          runtime_image,
          supersedes_image_id,
          COALESCE(NULLIF(family, ''), image_id) AS release_group,
          COALESCE(NULLIF(channel, ''), 'stable') AS release_channel,
          COALESCE(NULLIF(arch, ''), 'any') AS release_arch,
          COALESCE(gpu, false) AS release_gpu,
          COALESCE(created, updated) AS release_created,
          COALESCE(updated, created) AS release_updated
        FROM rootfs_images
       WHERE (
         COALESCE(prepull, false) = true
         OR (
           COALESCE(official, false) = true
           AND EXISTS (
             SELECT 1
               FROM unnest(COALESCE(tags, ARRAY[]::TEXT[])) AS tag
              WHERE LOWER(BTRIM(tag)) LIKE 'onboarding:%'
           )
         )
       )
         AND COALESCE(deleted, false) = false
         AND COALESCE(hidden, false) = false
         AND COALESCE(blocked, false) = false
         AND COALESCE(runtime_image, '') <> ''
         AND (
           arch IS NULL OR arch = '' OR arch = 'any' OR arch = $1
         )
      ),
      active AS (
        SELECT *
        FROM candidates AS candidate
        WHERE NOT EXISTS (
          SELECT 1
          FROM candidates AS newer
          WHERE newer.supersedes_image_id = candidate.image_id
        )
      ),
      ranked AS (
        SELECT *,
          ROW_NUMBER() OVER (
            PARTITION BY release_group, release_channel, release_arch, release_gpu
            ORDER BY release_created DESC NULLS LAST,
                     release_updated DESC NULLS LAST,
                     image_id DESC
          ) AS row_rank
        FROM active
      )
      SELECT runtime_image
        FROM ranked
       WHERE row_rank = 1
       ORDER BY release_created DESC NULLS LAST,
                release_updated DESC NULLS LAST,
                image_id ASC
    `,
    [arch],
  );
  for (const catalogRow of rows) {
    const image = `${catalogRow.runtime_image ?? ""}`.trim();
    if (image) images.add(image);
  }

  return Array.from(images);
}

async function waitForProviderStatus(opts: {
  entry: Awaited<ReturnType<typeof getProviderContext>>["entry"];
  creds: any;
  runtime: any;
  desired: Array<"running" | "off" | "stopped" | "starting" | "error">;
  timeoutMs?: number;
  intervalMs?: number;
}): Promise<"running" | "starting" | "off" | "stopped" | "error" | undefined> {
  const timeoutMs = opts.timeoutMs ?? 120000;
  const intervalMs = opts.intervalMs ?? 5000;
  const deadline = Date.now() + timeoutMs;
  let lastStatus:
    | "running"
    | "starting"
    | "off"
    | "stopped"
    | "error"
    | undefined;
  while (Date.now() < deadline) {
    try {
      if (opts.entry.provider.getStatus) {
        const status = await opts.entry.provider.getStatus(
          opts.runtime,
          opts.creds,
        );
        lastStatus = status;
      } else if (opts.entry.provider.getInstance) {
        const remote = await opts.entry.provider.getInstance(
          opts.runtime,
          opts.creds,
        );
        if (!remote) {
          lastStatus = "off";
        } else {
          const mapped =
            opts.entry.provider.mapStatus?.(remote.status) ??
            remote.status ??
            undefined;
          lastStatus = mapped as typeof lastStatus;
        }
      }
      if (lastStatus && opts.desired.includes(lastStatus)) {
        return lastStatus;
      }
      if (lastStatus === "error") return lastStatus;
    } catch (err) {
      logger.warn("provider wait status failed", { err });
    }
    await sleep(intervalMs);
  }
  return lastStatus;
}

async function waitForLambdaStatus(opts: {
  entry: Awaited<ReturnType<typeof getProviderContext>>["entry"];
  creds: any;
  runtime: any;
  desired: "running" | "stopped";
  timeoutMs?: number;
  intervalMs?: number;
}): Promise<"running" | "stopped" | "starting" | "error" | undefined> {
  const timeoutMs = opts.timeoutMs ?? 120000;
  const intervalMs = opts.intervalMs ?? 5000;
  const deadline = Date.now() + timeoutMs;
  let lastStatus: "running" | "stopped" | "starting" | "error" | undefined;
  while (Date.now() < deadline) {
    try {
      const status = await opts.entry.provider.getStatus(
        opts.runtime,
        opts.creds,
      );
      lastStatus = status;
      if (status === opts.desired) return status;
      if (status === "error") return status;
    } catch (err) {
      logger.warn("lambda wait status failed", { err });
    }
    await sleep(intervalMs);
  }
  return lastStatus;
}

async function waitForLambdaInstanceGone(opts: {
  entry: Awaited<ReturnType<typeof getProviderContext>>["entry"];
  creds: any;
  runtime: any;
  timeoutMs?: number;
  intervalMs?: number;
}): Promise<boolean> {
  const timeoutMs = opts.timeoutMs ?? 120000;
  const intervalMs = opts.intervalMs ?? 5000;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const inst = await opts.entry.provider.getInstance?.(
        opts.runtime,
        opts.creds,
      );
      if (!inst) return true;
    } catch (err) {
      logger.warn("lambda wait instance failed", { err });
    }
    await sleep(intervalMs);
  }
  return false;
}

async function observeProviderReadyStatus(opts: {
  row: any;
  providerId: ProviderId;
}): Promise<ProviderReadyObservation | undefined> {
  const runtime = opts.row.metadata?.runtime;
  if (!runtime?.instance_id) return undefined;
  try {
    const { entry, creds } = await getProviderContext(opts.providerId, {
      region: opts.row.region,
    });
    if (entry.provider.getInstance) {
      const remote = await entry.provider.getInstance(runtime, creds);
      if (!remote) {
        return {
          mapped_status: "stopped",
          provider_status: "missing",
          instance_missing: true,
        };
      }
      const mapped =
        (entry.provider.mapStatus?.(remote.status) as
          | ProviderReadyObservation["mapped_status"]
          | undefined) ??
        (remote.status as ProviderReadyObservation["mapped_status"]);
      return {
        mapped_status: mapped,
        provider_status: remote.status,
        public_ip: remote.public_ip,
        private_ip: remote.private_ip,
        internal_hostname: remote.internal_hostname,
      };
    }
    if (entry.provider.getStatus) {
      const status = await entry.provider.getStatus(runtime, creds);
      return {
        mapped_status: status,
        provider_status: status,
      };
    }
  } catch (err) {
    logger.warn("verify host ready provider status probe failed", {
      host_id: opts.row.id,
      provider: opts.providerId,
      err,
    });
  }
  return undefined;
}

function stoppedProviderStatus(
  observation: ProviderReadyObservation | undefined,
): "off" | "error" | undefined {
  const status = observation?.mapped_status;
  if (!status || status === "running" || status === "starting") {
    return undefined;
  }
  if (status === "error") return "error";
  if (status === "off" || status === "stopped") return "off";
  return undefined;
}

function metadataForProviderStoppedBeforeReady(opts: {
  metadata: any;
  observation: ProviderReadyObservation | undefined;
  message: string;
}) {
  const runtime = opts.metadata?.runtime;
  return {
    ...(opts.metadata ?? {}),
    last_error: opts.message,
    last_error_at: new Date().toISOString(),
    ...(runtime
      ? {
          runtime: {
            ...runtime,
            ...(opts.observation?.provider_status
              ? { provider_status: opts.observation.provider_status }
              : {}),
            ...(opts.observation?.public_ip
              ? { public_ip: opts.observation.public_ip }
              : opts.observation?.instance_missing
                ? { public_ip: null }
                : {}),
            ...(opts.observation?.private_ip
              ? { private_ip: opts.observation.private_ip }
              : {}),
            ...(opts.observation?.internal_hostname
              ? { internal_hostname: opts.observation.internal_hostname }
              : {}),
            observed_at: new Date().toISOString(),
          },
        }
      : {}),
    bootstrap: {
      status: "error",
      message: opts.message,
      updated_at: new Date().toISOString(),
    },
  };
}

// Each work handler runs with its own record of the host rows it loaded, so
// its metadata writes apply only what it changed relative to what it read
// (see buildHostUpdate). Without this, a handler that loaded the row before
// billing enforcement or a stop recorded something would write it back.
const hostSnapshots = new AsyncLocalStorage<Map<string, Record<string, any>>>();

function rememberHostSnapshot(id: string, metadata: any): void {
  const store = hostSnapshots.getStore();
  if (!store || !id) return;
  store.set(id, JSON.parse(JSON.stringify(metadata ?? {})));
}

async function loadHostRow(id: string) {
  const { rows } = await pool().query(
    "SELECT * FROM project_hosts WHERE id=$1 AND deleted IS NULL",
    [id],
  );
  if (rows[0]) rememberHostSnapshot(id, rows[0].metadata);
  return rows[0];
}

function currentMetricsWithoutSnapshot(metrics: any): any {
  if (!metrics || typeof metrics !== "object") return metrics;
  const next = { ...metrics };
  delete next.current;
  return Object.keys(next).length ? next : undefined;
}

function shouldResetToStoppedAfterStartFailure(opts: {
  action?: string;
  currentRow?: any;
  originalRow?: any;
}): boolean {
  if (opts.action !== "start" && opts.action !== "provision") {
    return false;
  }
  if (!opts.currentRow) return false;
  const currentRuntime = opts.currentRow.metadata?.runtime;
  if (currentRuntime?.instance_id) {
    return false;
  }
  return true;
}

function sanitizedMetadataForFailedStart(opts: {
  metadata: any;
  message: string;
  originalRow?: any;
}) {
  const nextMetadata = {
    ...(opts.metadata ?? {}),
    last_error: opts.message,
    last_error_at: new Date().toISOString(),
    bootstrap: {
      status: "error",
      message: opts.message,
      updated_at: new Date().toISOString(),
    },
  };
  delete nextMetadata.runtime;
  delete nextMetadata.dns;
  delete nextMetadata.cloudflare_tunnel;
  if (opts.originalRow?.metadata?.reprovision_required) {
    nextMetadata.reprovision_required = true;
  }
  const nextMetrics = currentMetricsWithoutSnapshot(nextMetadata.metrics);
  if (nextMetrics) {
    nextMetadata.metrics = nextMetrics;
  } else {
    delete nextMetadata.metrics;
  }
  return nextMetadata;
}

function clearDeletedProviderDiskIdentity(metadata: any, providerId?: string) {
  const nextMetadata = { ...(metadata ?? {}) };
  const machine = { ...(nextMetadata.machine ?? {}) };
  const machineMetadata = { ...(machine.metadata ?? {}) };
  if (providerId === "nebius") {
    delete machineMetadata.data_disk_id;
    delete machineMetadata.dataDiskId;
    delete machineMetadata.shared_disk_id;
    delete machineMetadata.sharedDiskId;
    delete machineMetadata.shared_disk_name;
    delete machineMetadata.sharedDiskName;
  }
  machine.metadata = machineMetadata;
  nextMetadata.machine = machine;
  return nextMetadata;
}

function metadataWithPreservedNebiusDisks(metadata: any, runtime: any) {
  const nextMetadata = { ...(metadata ?? {}) };
  const nextMachine = { ...(nextMetadata.machine ?? {}) };
  const nextMachineMeta = { ...(nextMachine.metadata ?? {}) };
  const runtimeMeta = runtime?.metadata ?? {};
  const dataDiskId = runtimeMeta.diskIds?.data;
  const sharedDiskId = runtimeMeta.diskIds?.scratch;
  if (dataDiskId) {
    nextMachineMeta.data_disk_id = dataDiskId;
  }
  if (sharedDiskId) {
    nextMachineMeta.shared_disk_id = sharedDiskId;
    if (runtimeMeta.shared_disk_name) {
      nextMachineMeta.shared_disk_name = runtimeMeta.shared_disk_name;
    }
  }
  nextMachine.metadata = nextMachineMeta;
  nextMetadata.machine = nextMachine;
  return nextMetadata;
}

async function observeStoppedStartFailure(opts: {
  action?: string;
  row: any;
  message: string;
}): Promise<boolean> {
  if (opts.action !== "start" && opts.action !== "provision") {
    return false;
  }
  const providerId = normalizeProviderId(opts.row.metadata?.machine?.cloud);
  if (!providerId || !opts.row.metadata?.runtime?.instance_id) {
    return false;
  }
  const observation = await observeProviderReadyStatus({
    row: opts.row,
    providerId,
  });
  const stoppedStatus = stoppedProviderStatus(observation);
  if (stoppedStatus !== "off") return false;
  const nextMetadata = metadataForProviderStoppedBeforeReady({
    metadata: opts.row.metadata ?? {},
    observation,
    message: opts.message,
  });
  await updateHostRow(opts.row.id, {
    status: "off",
    metadata: nextMetadata,
    last_seen: null,
    ...(observation?.instance_missing || !observation?.public_ip
      ? { public_url: null, internal_url: null }
      : {}),
  });
  return true;
}

function metadataForNebiusRecreateFallback(opts: {
  metadata: any;
  runtime: any;
  desiredPricing: HostPricingModel;
  effectivePricing: HostPricingModel;
  state?: HostSpotRecoveryState;
}) {
  const nextMetadata = metadataWithPreservedNebiusDisks(
    withPricingAndRecoveryMetadata(
      setRuntimeObservedAt(opts.metadata ?? {}, new Date()),
      {
        desired_pricing_model: opts.desiredPricing,
        effective_pricing_model: opts.effectivePricing,
        spot_recovery_state: opts.state,
      },
    ),
    opts.runtime,
  );
  delete nextMetadata.runtime;
  delete nextMetadata.dns;
  delete nextMetadata.cloudflare_tunnel;
  return nextMetadata;
}

function metadataForDetachedNebiusStop(metadata: any, runtime: any) {
  const nextMetadata = metadataWithPreservedNebiusDisks(
    setRuntimeObservedAt(metadata ?? {}, new Date()),
    runtime,
  );
  delete nextMetadata.runtime;
  delete nextMetadata.dns;
  delete nextMetadata.cloudflare_tunnel;
  return nextMetadata;
}

function nebiusRuntimeMismatch(opts: {
  desiredMachineType?: string;
  desiredPlatform?: string;
  desiredPricing: HostPricingModel;
  remote?: { metadata?: Record<string, any> } | null;
}): string | undefined {
  const remote = opts.remote?.metadata ?? {};
  if (
    remote.machine_type &&
    opts.desiredMachineType &&
    remote.machine_type !== opts.desiredMachineType
  ) {
    return `machine type is ${remote.machine_type}, expected ${opts.desiredMachineType}`;
  }
  if (
    remote.platform &&
    opts.desiredPlatform &&
    remote.platform !== opts.desiredPlatform
  ) {
    return `platform is ${remote.platform}, expected ${opts.desiredPlatform}`;
  }
  if (remote.pricing_model && remote.pricing_model !== opts.desiredPricing) {
    return `pricing model is ${remote.pricing_model}, expected ${opts.desiredPricing}`;
  }
  if (
    typeof remote.preemptible === "boolean" &&
    remote.preemptible !== (opts.desiredPricing === "spot")
  ) {
    return `preemptible is ${remote.preemptible}, expected ${
      opts.desiredPricing === "spot"
    }`;
  }
  return undefined;
}

function runtimeProviderStatusIsStopped(runtime: any): boolean {
  const status = `${runtime?.provider_status ?? ""}`.trim().toLowerCase();
  return ["off", "stopped", "stopping", "terminated"].includes(status);
}

// SET clauses for a host row update. Metadata is written as a patch against
// the snapshot this handler loaded (when there is one); desired_state only
// changes with a generation bump, which the database enforces.
function buildHostUpdate(
  id: string,
  updates: Record<string, any>,
  firstParam = 2,
): { sets: string[]; params: any[]; written: () => void } {
  const keys = Object.keys(updates).filter((key) => updates[key] !== undefined);
  const sets: string[] = [];
  const params: any[] = [];
  const next = () => firstParam + params.length;
  for (const key of keys) {
    if (key === "metadata") {
      const base = hostSnapshots.getStore()?.get(id);
      if (base) {
        const { set, remove } = metadataPatch(base, updates.metadata);
        const setParam = next();
        params.push(set);
        const removeParam = next();
        params.push(remove);
        sets.push(metadataPatchAssignment(setParam, removeParam));
        continue;
      }
    }
    sets.push(`${key}=$${next()}`);
    params.push(updates[key]);
  }
  return {
    sets,
    params,
    written: () => {
      if (updates.metadata !== undefined) {
        rememberHostSnapshot(id, updates.metadata);
      }
    },
  };
}

async function updateHostRow(id: string, updates: Record<string, any>) {
  if (updates.status !== undefined) {
    logger.debug("status update", {
      host_id: id,
      status: updates.status,
      source: "host-work",
      ...(process.env.COCALC_CLOUD_HOST_WORK_DEBUG_STACKS === "1"
        ? { stack: new Error().stack }
        : {}),
    });
  }
  const { sets, params, written } = buildHostUpdate(id, updates);
  if (!sets.length) return;
  await pool().query(
    `UPDATE project_hosts SET ${sets.join(", ")}, updated=NOW() WHERE id=$1 AND deleted IS NULL`,
    [id, ...params],
  );
  written();
}

// Like updateHostRow, but only while the host is not wanted stopped, checked
// in the same statement: recovery must never overwrite a stop that landed
// after its row was read. Returns whether the row was written.
async function updateHostRowUnlessStopped(
  id: string,
  updates: Record<string, any>,
): Promise<boolean> {
  const { sets, params, written } = buildHostUpdate(id, updates);
  const { rowCount } = await pool().query(
    `UPDATE project_hosts SET ${[...sets, "updated=NOW()"].join(", ")}
      WHERE id=$1 AND deleted IS NULL
        AND COALESCE(metadata->>'desired_state', '') <> 'stopped'`,
    [id, ...params],
  );
  if (rowCount) written();
  return (rowCount ?? 0) > 0;
}

// Record a recovery transition and queue its start under the host's current
// intent generation, in one transaction holding the host row (see
// recoverHostToRunning). Returns whether the start was queued.
async function transitionAndQueueRecoveryStart({
  host_id,
  updates,
  enqueue,
}: {
  host_id: string;
  updates: Record<string, any>;
  enqueue: (client: PoolClient, intent_generation: number) => Promise<unknown>;
}): Promise<boolean> {
  let written = () => {};
  const queued = await recoverHostToRunning({
    host_id,
    write: async (client) => {
      const update = buildHostUpdate(host_id, updates);
      if (!update.sets.length) return;
      await client.query(
        `UPDATE project_hosts SET ${[...update.sets, "updated=NOW()"].join(", ")}
          WHERE id=$1`,
        [host_id, ...update.params],
      );
      written = update.written;
    },
    enqueue,
  });
  if (queued) written();
  return queued;
}

function runtimeSshServer(row: any, runtime: any): string | null | undefined {
  const providerId = normalizeProviderId(row?.metadata?.machine?.cloud);
  const publicIp = `${runtime?.public_ip ?? ""}`.trim();
  if (providerId === "gcp" && publicIp) {
    return `${publicIp}:2222`;
  }
  return row?.ssh_server;
}

function setRuntimeObservedAt(metadata: any, at: Date): any {
  if (!metadata?.runtime) return metadata;
  return {
    ...metadata,
    runtime: {
      ...metadata.runtime,
      observed_at: at.toISOString(),
    },
  };
}

function clearVerificationFields(
  state: HostSpotRecoveryState | undefined,
): HostSpotRecoveryState | undefined {
  if (!state) return state;
  const next = { ...state };
  delete next.verification_started_at;
  delete next.verification_deadline_at;
  return next;
}

function compactIdleSpotRecoveryState(
  state: HostSpotRecoveryState | undefined,
): HostSpotRecoveryState | undefined {
  if (!state) return state;
  const next: HostSpotRecoveryState = { phase: "idle" };
  if (state.last_probe_at) next.last_probe_at = state.last_probe_at;
  if (state.last_probe_result) next.last_probe_result = state.last_probe_result;
  if (state.last_probe_error) next.last_probe_error = state.last_probe_error;
  if (state.active_machine_type) {
    next.active_machine_type = state.active_machine_type;
  }
  if (state.last_preempted_at) {
    next.last_preempted_at = state.last_preempted_at;
  }
  if (state.standard_hold_until) {
    next.standard_hold_until = state.standard_hold_until;
  }
  return next;
}

function idleRecoveryHistoryIsFresh(
  state: HostSpotRecoveryState,
  policy: Required<HostSpotRecoveryPolicy> | undefined,
  now = new Date(),
): boolean {
  if (state.phase !== "idle") return true;
  if (!state.outage_started_at || !state.last_recovered_at) return false;
  const recoveredAt = new Date(state.last_recovered_at);
  if (Number.isNaN(recoveredAt.getTime())) return false;
  const retentionMs = Math.max(
    MIN_SPOT_RECOVERY_IDLE_HISTORY_MS,
    policy ? spotRetryWindowMs(policy) : 0,
  );
  return now.getTime() - recoveredAt.getTime() <= retentionMs;
}

function recoveryStateForStart(
  state: HostSpotRecoveryState | undefined,
  policy: Required<HostSpotRecoveryPolicy> | undefined,
): HostSpotRecoveryState | undefined {
  if (!state) return state;
  if (state.phase !== "idle") return state;
  if (idleRecoveryHistoryIsFresh(state, policy)) return state;
  return compactIdleSpotRecoveryState(state);
}

function idleStateAfterSpotRecoverySuccess(
  state: HostSpotRecoveryState | undefined,
): HostSpotRecoveryState {
  const next = compactIdleSpotRecoveryState(state) ?? { phase: "idle" };
  if (state?.outage_started_at) {
    next.outage_started_at = state.outage_started_at;
    next.last_recovered_at = new Date().toISOString();
  }
  if (state?.attempt != null) {
    next.attempt = state.attempt;
  }
  return next;
}

function clearHostLastErrorMetadata(metadata: any): any {
  const next = { ...(metadata ?? {}) };
  delete next.last_error;
  delete next.last_error_at;
  return next;
}

function hostLastSeenMs(row: any): number {
  if (!row?.last_seen) return 0;
  const ms = new Date(row.last_seen as any).getTime();
  return Number.isFinite(ms) ? ms : 0;
}

function hostIsOperationalSince(row: any, sinceIso?: string): boolean {
  const status = `${row?.status ?? ""}`.trim().toLowerCase();
  if (status !== "running" && status !== "active") return false;
  const sinceMs = sinceIso ? new Date(sinceIso).getTime() : 0;
  const lastSeenMs = hostLastSeenMs(row);
  return lastSeenMs > 0 && lastSeenMs >= sinceMs;
}

function hostHeartbeatIsFresh(row: any, now = new Date()): boolean {
  const lastSeenMs = hostLastSeenMs(row);
  return (
    lastSeenMs > 0 &&
    now.getTime() - lastSeenMs <= HOST_READY_HEARTBEAT_FRESH_MS
  );
}

function withPricingAndRecoveryMetadata(
  metadata: any,
  opts: {
    desired_pricing_model?: HostPricingModel;
    effective_pricing_model?: HostPricingModel;
    spot_recovery_state?: HostSpotRecoveryState | null;
  },
) {
  const next = { ...(metadata ?? {}) };
  const desired =
    opts.desired_pricing_model ?? desiredPricingModel({ metadata });
  next.pricing_model = desired;
  next.desired_pricing_model = desired;
  next.effective_pricing_model =
    opts.effective_pricing_model ?? effectivePricingModel({ metadata });
  if (opts.spot_recovery_state === null) {
    delete next.spot_recovery_state;
  } else if (opts.spot_recovery_state) {
    next.spot_recovery_state = opts.spot_recovery_state;
  }
  return next;
}

async function scheduleHostReadyVerification(opts: {
  row: any;
  provider?: string;
  started_at: Date;
  deadline_at?: Date;
}) {
  const deadlineAt =
    opts.deadline_at ??
    new Date(opts.started_at.getTime() + HOST_READY_VERIFY_DEADLINE_MS);
  await enqueueCloudVmWork({
    vm_id: opts.row.id,
    action: "verify_host_ready",
    not_before: new Date(
      opts.started_at.getTime() + HOST_READY_VERIFY_DELAY_MS,
    ),
    payload: {
      provider: opts.provider,
      started_at: opts.started_at.toISOString(),
      deadline_at: deadlineAt.toISOString(),
    },
  });
}

async function scheduleSpotProbe(opts: {
  row: any;
  provider?: string;
  not_before: Date;
  after_current_probe?: boolean;
  payload?: Record<string, any>;
}) {
  const enqueue = opts.after_current_probe
    ? enqueueCloudVmWork
    : enqueueCloudVmWorkOnce;
  await enqueue({
    vm_id: opts.row.id,
    action: "probe_spot",
    not_before: opts.not_before,
    payload: {
      ...(opts.payload ?? {}),
      provider: opts.provider,
    },
  });
}

// Projects on the host with user or agent activity recently: a return to
// Spot restarts the host, so only do it unannounced when nothing is going on.
async function countRecentlyActiveHostProjects(
  hostId: string,
): Promise<number> {
  try {
    const { rows } = await pool().query(
      `SELECT COUNT(*)::int AS active
         FROM projects
        WHERE host_id=$1
          AND last_edited > NOW() - ($2 || ' minutes')::interval`,
      [hostId, `${SPOT_RETURN_QUIET_MINUTES}`],
    );
    return Number(rows[0]?.active ?? 0);
  } catch (err) {
    logger.warn("spot return: unable to read host activity", {
      host_id: hostId,
      err: `${err}`,
    });
    // Unknown activity is not quiet.
    return 1;
  }
}

function shouldFallbackToStandard(opts: {
  state: HostSpotRecoveryState | undefined;
  policy: Required<HostSpotRecoveryPolicy>;
  now: Date;
}): boolean {
  if (!opts.policy.standard_fallback_enabled) return false;
  const attemptStartedAt =
    opts.state?.machine_type_attempt_started_at ??
    opts.state?.outage_started_at;
  const outageStartedAt = attemptStartedAt
    ? new Date(attemptStartedAt)
    : undefined;
  const attempts = Number(opts.state?.attempt ?? 0);
  if (
    opts.policy.max_restore_attempts_before_fallback > 0 &&
    attempts >= opts.policy.max_restore_attempts_before_fallback
  ) {
    return true;
  }
  if (!outageStartedAt || Number.isNaN(outageStartedAt.getTime())) return false;
  return (
    opts.now.getTime() - outageStartedAt.getTime() >=
    spotRetryWindowMs(opts.policy)
  );
}

function gcpAlternateSpotMachineTypes(opts: {
  desiredMachineType?: string;
  policy: Required<HostSpotRecoveryPolicy>;
}): string[] {
  const desired = `${opts.desiredMachineType ?? ""}`.trim();
  const configured = opts.policy.alternate_spot_machine_types;
  return Array.from(new Set([desired, ...configured].filter(Boolean)));
}

function hostFundingMode(row: any): HostFundingMode | undefined {
  const value = `${row?.metadata?.billing?.funding_mode ?? ""}`
    .trim()
    .toLowerCase();
  if (
    value === "account-prepaid" ||
    value === "account-postpaid" ||
    value === "site-funded"
  ) {
    return value;
  }
  return undefined;
}

function runtimeMachineType(runtime: any): string | undefined {
  const value = `${runtime?.metadata?.machine_type ?? ""}`.trim();
  return value ? value.split("/").pop() : undefined;
}

function activeAlternateSpotMachineType(
  row: any,
  state: HostSpotRecoveryState | undefined,
): { active: string; desired: string } | undefined {
  if (
    hostFundingMode(row) !== "site-funded" ||
    effectivePricingModel(row) !== "spot"
  ) {
    return undefined;
  }
  const desired = `${row?.metadata?.machine?.machine_type ?? ""}`.trim();
  const active =
    `${state?.active_machine_type ?? ""}`.trim() ||
    runtimeMachineType(row?.metadata?.runtime);
  if (!active || !desired || active === desired) return undefined;
  return { active, desired };
}

async function scheduleSpotRetry(opts: {
  row: any;
  provider?: string;
  policy: Required<HostSpotRecoveryPolicy>;
  state?: HostSpotRecoveryState;
  reason: string;
  now?: Date;
  // Backoff step when the Spot attempt counter does not advance (retries of
  // fallback options); defaults to the attempt counter.
  backoff_step?: number;
}) {
  const now = opts.now ?? new Date();
  const attempt = Math.max(1, Number(opts.state?.attempt ?? 0));
  const delayMs = computeSpotRetryDelayMs({
    attempt: Math.max(1, Number(opts.backoff_step ?? attempt)),
    policy: opts.policy,
  });
  const nextRetryAt = new Date(now.getTime() + delayMs);
  const nextState: HostSpotRecoveryState = {
    ...(opts.state ?? { phase: "retrying_spot" }),
    phase: "retrying_spot",
    outage_started_at: opts.state?.outage_started_at ?? now.toISOString(),
    attempt,
    next_retry_at: nextRetryAt.toISOString(),
  };
  const nextMetadata = withPricingAndRecoveryMetadata(opts.row.metadata, {
    desired_pricing_model: desiredPricingModel(opts.row),
    effective_pricing_model: effectivePricingModel(opts.row),
    spot_recovery_state: clearVerificationFields(nextState),
  });
  nextMetadata.desired_state = "running";
  // A stop that landed after the row was read wins: no retry.
  if (
    !(await transitionAndQueueRecoveryStart({
      host_id: opts.row.id,
      updates: {
        status: "starting",
        metadata: nextMetadata,
        last_seen: null,
      },
      enqueue: async (client, intent_generation) =>
        await enqueueCloudVmFollowUpWork(
          {
            vm_id: opts.row.id,
            action: "start",
            not_before: nextRetryAt,
            payload: {
              provider: opts.provider,
              source: "spot_recovery_retry",
              reason: opts.reason,
              intent_generation,
            },
          },
          { inTransaction: client },
        ),
    }))
  ) {
    return false;
  }
  await logCloudVmEvent({
    vm_id: opts.row.id,
    action: "spot_restore_retry_scheduled",
    status: "success",
    provider: opts.provider,
    runtime: {
      next_retry_at: nextRetryAt.toISOString(),
      attempt,
      reason: opts.reason,
    },
  });
  return true;
}

function managesCloudflareTunnel(row: any): boolean {
  const machine = row?.metadata?.machine ?? {};
  if (machine?.cloud === "self-host") {
    return machine?.metadata?.self_host_mode === "cloudflare";
  }
  return true;
}

function resolveInternalUrlForHost(
  row: any,
  opts: { publicUrl?: string | null; routeMode?: unknown } = {},
): string | undefined {
  const routeMode = resolveProjectHostRouteMode(opts.routeMode);
  if (routeMode === "public") {
    return `${opts.publicUrl ?? row?.public_url ?? ""}`.trim() || undefined;
  }
  const providerId = normalizeProviderId(row?.metadata?.machine?.cloud);
  if (providerId === "gcp") {
    return resolveGcpManagedHostInternalUrl({
      runtime: row?.metadata?.runtime,
      // Managed GCP hosts retain their private HTTP listener even when their
      // public browser route uses a proxied A record.
      tunnelEnabled: managesCloudflareTunnel(row),
      routeMode,
    });
  }
  return undefined;
}

async function ensureDnsForHost(row: any) {
  if (!managesCloudflareTunnel(row)) {
    return;
  }
  if (hostPublicRouteMigrationInProgress(row)) {
    return;
  }
  const { project_hosts_route_mode: routeMode } = await getServerSettings();
  if (activeHostPublicRouteMode(row) === "cloudflare-proxy") {
    if (!row?.metadata?.runtime?.public_ip) return;
    if (!(await hasDns())) return;
    await enqueueHostDnsReconciliation(row.id, "ensure-dns-for-host");
    try {
      const dns = await ensureHostDns({
        host_id: row.id,
        ipAddress: row.metadata.runtime.public_ip,
        record_id:
          row.metadata?.dns?.record_id ??
          row.metadata?.cloudflare_tunnel?.record_id,
      });
      row.metadata = { ...row.metadata, dns };
      await updateHostRow(row.id, {
        metadata: row.metadata,
        public_url: `https://${dns.name}`,
        internal_url:
          resolveInternalUrlForHost(
            { ...row, metadata: row.metadata },
            { publicUrl: `https://${dns.name}`, routeMode },
          ) ??
          row.internal_url ??
          `https://${dns.name}`,
      });
      await syncHostContentDns(row);
    } catch (err) {
      logger.warn(
        "direct project-host DNS update failed; durable retry queued",
        {
          host_id: row.id,
          err,
        },
      );
    }
    try {
      await ensureDirectCloudflareIngressForHost(row);
    } catch (err) {
      logger.warn("direct project-host ingress update failed", {
        host_id: row.id,
        err,
      });
    }
    return;
  }
  if (await hasCloudflareTunnel()) {
    try {
      const existing = row.metadata?.cloudflare_tunnel;
      const tunnel = await ensureCloudflareTunnelForHost({
        host_id: row.id,
        existing,
      });
      if (!tunnel) return;
      const tunnelChanged =
        !existing ||
        existing.id !== tunnel.id ||
        existing.hostname !== tunnel.hostname ||
        existing.record_id !== tunnel.record_id ||
        existing.ssh_hostname !== tunnel.ssh_hostname ||
        existing.ssh_record_id !== tunnel.ssh_record_id ||
        existing.token !== tunnel.token;
      const nextMetadata = {
        ...(row.metadata ?? {}),
        cloudflare_tunnel: tunnel,
        ...(tunnelChanged
          ? {
              bootstrap: {
                ...(row.metadata?.bootstrap ?? {}),
                status: "pending",
              },
            }
          : {}),
      };
      row.metadata = nextMetadata;
      const nextUrls = {
        public_url: `https://${tunnel.hostname}`,
        internal_url:
          resolveInternalUrlForHost(
            {
              ...row,
              metadata: nextMetadata,
            },
            {
              publicUrl: `https://${tunnel.hostname}`,
              routeMode,
            },
          ) ?? `https://${tunnel.hostname}`,
      };
      await updateHostRow(row.id, {
        metadata: nextMetadata,
        public_url: nextUrls.public_url,
        internal_url: nextUrls.internal_url,
      });
    } catch (err) {
      logger.warn("cloudflare tunnel ensure failed", {
        host_id: row.id,
        err,
      });
    }
    return;
  }
  if (!row?.metadata?.runtime?.public_ip) return;
  if (!(await hasDns())) return;
  try {
    const dns = await ensureHostDns({
      host_id: row.id,
      ipAddress: row.metadata.runtime.public_ip,
      record_id: row.metadata?.dns?.record_id,
    });
    row.metadata = { ...row.metadata, dns };
    const nextUrls = {
      public_url: `https://${dns.name}`,
      internal_url:
        resolveInternalUrlForHost(
          {
            ...row,
            metadata: row.metadata,
          },
          {
            publicUrl: `https://${dns.name}`,
            routeMode,
          },
        ) ?? `https://${dns.name}`,
    };
    await updateHostRow(row.id, {
      metadata: row.metadata,
      public_url: nextUrls.public_url,
      internal_url: nextUrls.internal_url,
    });
    await syncHostContentDns(row);
  } catch (err) {
    logger.warn("dns update failed", { host_id: row.id, err });
  }
}

async function refreshRuntimeNetworkInfo(row: any) {
  const machine: HostMachine = row.metadata?.machine ?? {};
  const runtime = row.metadata?.runtime;
  const providerId = normalizeProviderId(machine.cloud);
  if (!providerId || !runtime?.instance_id) return undefined;
  logger.debug("refreshRuntimeNetworkInfo: fetching", {
    host_id: row.id,
    provider: providerId,
    instance_id: runtime.instance_id,
  });
  const { entry, creds } = await getProviderContext(providerId, {
    region: row.region,
  });
  if (!entry.provider.getInstance) return undefined;
  const instance = await entry.provider.getInstance(runtime, creds);
  const mappedStatus = instance?.status
    ? (entry.provider.mapStatus?.(instance.status) ?? instance.status)
    : undefined;
  const network = {
    public_ip: instance?.public_ip ?? undefined,
    private_ip: instance?.private_ip ?? undefined,
    internal_hostname: instance?.internal_hostname ?? undefined,
    provider_status:
      instance?.status ?? (instance == null ? "missing" : undefined),
    mapped_status: mappedStatus,
    instance_missing: instance == null,
  };
  logger.debug("refreshRuntimeNetworkInfo: result", {
    host_id: row.id,
    provider: providerId,
    instance_id: runtime.instance_id,
    network,
  });
  return network;
}

async function scheduleRuntimeRefresh(row: any, opts?: { force?: boolean }) {
  const runtime = row.metadata?.runtime;
  const providerId = normalizeProviderId(row.metadata?.machine?.cloud);
  const force = !!opts?.force;
  if (!runtime?.instance_id) {
    logger.debug("scheduleRuntimeRefresh: skip (no instance_id)", {
      host_id: row.id,
      provider: providerId ?? row.metadata?.machine?.cloud,
      force,
    });
    return;
  }
  const hasResolvedNetwork =
    !!runtime.public_ip ||
    (providerId === "nebius" &&
      (!!runtime.private_ip || !!runtime.internal_hostname));
  if (hasResolvedNetwork && !force) {
    logger.debug("scheduleRuntimeRefresh: skip (network already resolved)", {
      host_id: row.id,
      provider: providerId ?? row.metadata?.machine?.cloud,
      public_ip: runtime.public_ip,
      private_ip: runtime.private_ip,
      internal_hostname: runtime.internal_hostname,
      force,
    });
    return;
  }
  logger.debug("scheduleRuntimeRefresh", {
    host_id: row.id,
    provider: providerId ?? row.metadata?.machine?.cloud,
    instance_id: runtime.instance_id,
    force,
  });
  const enqueueFn = force ? enqueueCloudVmWork : enqueueCloudVmWorkOnce;
  const enqueued = await enqueueFn({
    vm_id: row.id,
    action: "refresh_runtime",
    payload: {
      provider: providerId ?? row.metadata?.machine?.cloud,
      attempt: 0,
      force,
    },
  });
  if (enqueued || force) {
    logger.info("scheduleRuntimeRefresh: enqueue", {
      host_id: row.id,
      provider: providerId ?? row.metadata?.machine?.cloud,
      instance_id: runtime.instance_id,
      force,
    });
  } else {
    logger.debug("scheduleRuntimeRefresh: already queued", {
      host_id: row.id,
      provider: providerId ?? row.metadata?.machine?.cloud,
      instance_id: runtime.instance_id,
    });
  }
}

async function reconcileRuntimeNetworkAfterStart(
  row: any,
  providerId: string | undefined,
): Promise<void> {
  if (providerId === "gcp") {
    try {
      // A restarted GCP VM can receive a new ephemeral public IP. Refresh it
      // before readiness verification so direct Cloudflare routes converge
      // without waiting for a later queued worker or failed public probe.
      await handleRefreshRuntime({
        ...row,
        payload: {
          provider: providerId,
          force: true,
          attempt: 0,
          source: "post_start",
        },
      });
      return;
    } catch (err) {
      logger.warn("post-start runtime network reconciliation failed", {
        host_id: row.id,
        provider: providerId,
        err,
      });
    }
  }
  await ensureDnsForHost(row);
  await scheduleRuntimeRefresh(row, { force: providerId === "gcp" });
}

async function reconcileDesiredPublicRouteAfterReady({
  host,
  providerId,
  verificationPayload,
}: {
  host: any;
  providerId?: string;
  verificationPayload?: Record<string, any>;
}): Promise<void> {
  if (providerId !== "gcp") {
    return;
  }
  if (hostPublicRouteMigrationInProgress(host)) {
    // A terminated worker's readiness lease expires before the migration
    // marker does. Keep a durable retry instead of completing the last check.
    await enqueueCloudVmWork({
      vm_id: host.id,
      action: "verify_host_ready",
      not_before: new Date(Date.now() + 60_000),
      payload: { ...verificationPayload, provider: providerId },
    });
    return;
  }
  const desiredMode = desiredHostPublicRouteMode(host);
  if (activeHostPublicRouteMode(host) === desiredMode) {
    return;
  }
  try {
    await migrateHostPublicRouteInternal({
      id: host.id,
      mode: desiredMode,
    });
  } catch (err) {
    // The guarded migration restores the tunnel route on failure. Keep the
    // healthy host available and retry after its next lifecycle verification.
    logger.warn("failed to reconcile desired project-host public route", {
      host_id: host.id,
      desired_mode: desiredMode,
      err,
    });
  }
}

function maybeReplaceIpInUrl(
  urlValue: string | null | undefined,
  previousIp: string | undefined,
  nextIp: string,
): string | null | undefined {
  if (!urlValue || !previousIp || previousIp === nextIp) return urlValue;
  try {
    const parsed = new URL(urlValue);
    if (parsed.hostname !== previousIp) return urlValue;
    parsed.hostname = nextIp;
    return parsed.toString();
  } catch {
    return urlValue;
  }
}

async function handleProvision(row: any) {
  const machine: HostMachine = row.metadata?.machine ?? {};
  const selfHostMode = machine?.metadata?.self_host_mode;
  const effectiveSelfHostMode =
    machine?.cloud === "self-host" && !selfHostMode ? "local" : selfHostMode;
  const isLocalSelfHost =
    machine?.cloud === "self-host" && effectiveSelfHostMode === "local";
  const providerId = normalizeProviderId(machine.cloud);
  const serverSettings = await getServerSettings();
  if (!providerId) {
    await updateHostRow(row.id, { status: "running" });
    return;
  }
  if (providerId !== "self-host" && providerId !== "local") {
    const { dns } = serverSettings;
    const host = (dns ?? "").trim().toLowerCase();
    const invalid =
      !host ||
      host === "localhost" ||
      host.startsWith("localhost:") ||
      host.startsWith("http://localhost") ||
      host.startsWith("https://localhost") ||
      host.startsWith("http://127.0.0.1") ||
      host.startsWith("https://127.0.0.1") ||
      host.startsWith("127.0.0.1");
    if (invalid) {
      throw new Error(
        "External Domain Name must be configured before provisioning cloud project hosts.",
      );
    }
  }
  logger.debug("handleProvision: begin", {
    host_id: row.id,
    provider: providerId,
  });
  if (!row.metadata?.runtime?.instance_id) {
    await removeHostSshKnownHostAlias({
      host_id: row.id,
      reason: "provision",
    });
  }
  let startupScript: string | undefined;
  if (providerId) {
    try {
      const { baseUrl } = await resolveLaunchpadBootstrapUrl({
        preferCurrentBay: true,
        requirePublic: providerId !== "self-host" && providerId !== "local",
      });
      const token = await createProjectHostBootstrapToken(row.id);
      startupScript = await buildCloudInitStartupScript(
        row,
        token.token,
        baseUrl,
        undefined,
      );
      const nextMetadata = {
        ...(row.metadata ?? {}),
        bootstrap: {
          ...(row.metadata?.bootstrap ?? {}),
          status: "pending",
          pending_at: new Date().toISOString(),
          source: "cloud-init",
        },
      };
      row.metadata = nextMetadata;
      await updateHostRow(row.id, { metadata: nextMetadata });
    } catch (err) {
      logger.warn("cloud-init bootstrap preparation failed", {
        host_id: row.id,
        provider: providerId,
        err,
      });
      if (providerId !== "self-host" && providerId !== "local") {
        throw err;
      }
    }
  }
  const provisioned = await provisionIfNeeded(row, { startupScript });
  const runtime = provisioned.metadata?.runtime;
  const observedAt = new Date();
  let nextMetadata = setRuntimeObservedAt(provisioned.metadata, observedAt);
  logger.debug("handleProvision: runtime", {
    host_id: row.id,
    provider: providerId,
    runtime,
  });
  let nextStatus = provisioned.status ?? "running";
  if (providerId === "lambda" && runtime?.instance_id) {
    await updateHostRow(row.id, {
      status: "starting",
      last_seen: null,
      metadata: nextMetadata,
    });
    const { entry, creds } = await getProviderContext(providerId, {
      region: row.region,
    });
    const waitedStatus = await waitForLambdaStatus({
      entry,
      creds,
      runtime,
      desired: "running",
    });
    const observedAtDone = new Date();
    nextMetadata = setRuntimeObservedAt(nextMetadata, observedAtDone);
    nextStatus = waitedStatus ?? "starting";
  } else if (
    (providerId === "nebius" || providerId === "hyperstack") &&
    runtime?.instance_id
  ) {
    await updateHostRow(row.id, {
      status: "starting",
      last_seen: null,
      metadata: nextMetadata,
    });
    const { entry, creds } = await getProviderContext(providerId, {
      region: row.region,
    });
    const waitedStatus = await waitForProviderStatus({
      entry,
      creds,
      runtime,
      desired: ["running"],
    });
    const observedAtDone = new Date();
    nextMetadata = setRuntimeObservedAt(nextMetadata, observedAtDone);
    nextStatus = waitedStatus ?? "starting";
    if (providerId === "nebius" && entry.provider.getInstance) {
      const effectivePricing = effectivePricingModel({
        metadata: nextMetadata,
      });
      const remote = await entry.provider.getInstance(runtime, creds);
      const mismatch = nebiusRuntimeMismatch({
        desiredMachineType: machine.machine_type,
        desiredPlatform: machine.metadata?.platform,
        desiredPricing: effectivePricing,
        remote,
      });
      if (mismatch) {
        logger.warn("handleProvision: Nebius runtime mismatch after create", {
          host_id: row.id,
          instance_id: runtime.instance_id,
          mismatch,
        });
        // Content origins stop resolving before the address can be released.
        await releaseHostContentDns(row);
        await entry.provider.deleteHost(runtime, creds, {
          preserveDataDisk: true,
        });
        throw new Error(
          `Nebius created a VM that does not match the requested host configuration (${mismatch})`,
        );
      }
    }
  }
  const publicUrl = isLocalSelfHost
    ? null
    : (provisioned.public_url ??
      (runtime?.public_ip ? `http://${runtime.public_ip}` : undefined));
  const internalUrl = isLocalSelfHost
    ? null
    : (resolveInternalUrlForHost(provisioned, {
        publicUrl,
        routeMode: serverSettings.project_hosts_route_mode,
      }) ??
      provisioned.internal_url ??
      (runtime?.public_ip ? `http://${runtime.public_ip}` : undefined));
  const startedAt = new Date();
  const statusForRecord =
    providerId && providerId !== "self-host" && providerId !== "local"
      ? "starting"
      : nextStatus;
  await updateHostRow(provisioned.id, {
    metadata: nextMetadata,
    status: statusForRecord,
    public_url: publicUrl,
    internal_url: internalUrl,
    ssh_server: runtimeSshServer(provisioned, runtime),
  });
  await ensureDnsForHost({
    ...provisioned,
    metadata: nextMetadata,
    status: statusForRecord,
    public_url: publicUrl,
    internal_url: internalUrl,
  });
  await scheduleRuntimeRefresh({ ...provisioned, metadata: nextMetadata });
  if (providerId) {
    await scheduleHostReadyVerification({
      row: { ...provisioned, metadata: nextMetadata },
      provider: providerId,
      started_at: startedAt,
    });
  }
  await bumpReconcile(providerId, DEFAULT_INTERVALS.running_ms);
  await logCloudVmEvent({
    vm_id: row.id,
    action: "create",
    status: "success",
    provider: providerId,
    spec: machine,
    runtime: runtime ?? undefined,
  });
}

async function handleStart(row: any) {
  const machine: HostMachine = row.metadata?.machine ?? {};
  const runtime = row.metadata?.runtime;
  const reprovisionRequired = !!row.metadata?.reprovision_required;
  const providerId = normalizeProviderId(machine.cloud);
  const desiredPricing = desiredPricingModel(row);
  const currentEffectivePricing = effectivePricingModel(row);
  const managedSpotRecovery = isSpotRecoveryManagedHost(row);
  const recoveryPolicy = spotRecoveryPolicy(row);
  const currentRecoveryState = recoveryStateForStart(
    spotRecoveryState(row),
    recoveryPolicy,
  );
  logger.debug("handleStart: begin", {
    host_id: row.id,
    provider: providerId ?? machine.cloud,
    runtime,
    reprovision_required: reprovisionRequired,
  });
  // One-time recovery: if stop previously revoked tokens, restore the latest
  // unexpired bootstrap/master token so persistent VMs can reconnect on boot.
  try {
    const restored = await restoreProjectHostTokensForRestart(row.id);
    if (restored.restored.length > 0) {
      logger.info("handleStart: restored host tokens for restart", {
        host_id: row.id,
        restored: restored.restored,
      });
    }
  } catch (err) {
    logger.warn("handleStart: failed restoring host tokens for restart", {
      host_id: row.id,
      err,
    });
  }
  if (providerId) {
    if (!runtime?.instance_id || reprovisionRequired) {
      // If the VM was deprovisioned, treat "start" as "create" and provision now.
      if (reprovisionRequired && runtime?.instance_id) {
        const { entry, creds } = await getProviderContext(providerId, {
          region: row.region,
        });
        logger.info("handleStart: reprovision delete", {
          host_id: row.id,
          provider: providerId,
          instance_id: runtime.instance_id,
          zone: runtime.zone,
        });
        // Content origins stop resolving before the address can be released.
        await releaseHostContentDns(row);
        await entry.provider.deleteHost(runtime, creds, {
          preserveDataDisk: true,
        });
        await removeHostSshKnownHostAlias({
          host_id: row.id,
          reason: "reprovision",
        });
      }
      const clearedMetadata = {
        ...(row.metadata ?? {}),
      };
      if (reprovisionRequired && runtime?.instance_id) {
        const nextMachine = { ...(clearedMetadata.machine ?? {}) };
        const nextMachineMeta = { ...(nextMachine.metadata ?? {}) };
        if (providerId === "gcp") {
          const runtimeMeta = runtime.metadata as
            | { data_disk_name?: string }
            | undefined;
          nextMachineMeta.data_disk_name =
            runtimeMeta?.data_disk_name ?? `${runtime.instance_id}-data`;
        } else if (providerId === "nebius") {
          const runtimeMeta = runtime.metadata as
            | { diskIds?: { data?: string } }
            | undefined;
          if (runtimeMeta?.diskIds?.data) {
            nextMachineMeta.data_disk_id = runtimeMeta.diskIds.data;
          }
        } else if (providerId === "hyperstack") {
          const runtimeMeta = runtime.metadata as
            | { data_volume_id?: number; data_volume_name?: string }
            | undefined;
          if (runtimeMeta?.data_volume_id) {
            nextMachineMeta.data_volume_id = runtimeMeta.data_volume_id;
          }
          if (runtimeMeta?.data_volume_name) {
            nextMachineMeta.data_volume_name = runtimeMeta.data_volume_name;
          }
        }
        nextMachine.metadata = nextMachineMeta;
        clearedMetadata.machine = nextMachine;
      }
      delete clearedMetadata.runtime;
      delete clearedMetadata.dns;
      delete clearedMetadata.cloudflare_tunnel;
      delete clearedMetadata.reprovision_required;
      const rowForProvision = {
        ...row,
        metadata: clearedMetadata,
      };
      const observedAt = new Date();
      const metadataWithObserved = setRuntimeObservedAt(
        rowForProvision.metadata,
        observedAt,
      );
      await updateHostRow(row.id, {
        metadata: metadataWithObserved,
        status: "starting",
        last_seen: null,
        public_url: null,
        internal_url: null,
      });
      await handleProvision({
        ...rowForProvision,
        metadata: metadataWithObserved,
      });
      await logCloudVmEvent({
        vm_id: row.id,
        action: "start",
        status: "success",
        provider: providerId,
        spec: machine,
      });
      return;
    }
    const { entry, creds } = await getProviderContext(providerId, {
      region: row.region,
    });
    const shutdownNoticeAt = `${row.metadata?.shutdown_notice?.at ?? ""}`;
    const shutdownRecoverySource = `${row.payload?.source ?? ""}`;
    if (
      shutdownNoticeAt &&
      ["shutdown_notice", "shutdown_provider_wait"].includes(
        shutdownRecoverySource,
      ) &&
      entry.provider.getInstance
    ) {
      const remote = await entry.provider.getInstance(runtime, creds);
      const providerStatus = `${remote?.status ?? ""}`.trim().toLowerCase();
      const mappedStatus = `${
        entry.provider.mapStatus?.(providerStatus) ?? providerStatus
      }`.toLowerCase();
      const noticeMs = Date.parse(shutdownNoticeAt);
      const stillWithinShutdownWindow =
        Number.isFinite(noticeMs) &&
        Date.now() - noticeMs < HOST_SHUTDOWN_PROVIDER_WAIT_MS;
      if (
        stillWithinShutdownWindow &&
        ["running", "starting", "active", "provisioning", "staging"].includes(
          mappedStatus,
        )
      ) {
        const nextRetryAt = new Date(
          Date.now() + HOST_SHUTDOWN_PROVIDER_POLL_MS,
        );
        const waitingState: HostSpotRecoveryState = {
          ...(currentRecoveryState ?? { phase: "retrying_spot" }),
          phase: "retrying_spot",
          outage_started_at:
            currentRecoveryState?.outage_started_at ?? shutdownNoticeAt,
          next_retry_at: nextRetryAt.toISOString(),
        };
        await updateHostRow(row.id, {
          status: "starting",
          last_seen: null,
          metadata: withPricingAndRecoveryMetadata(row.metadata ?? {}, {
            desired_pricing_model: desiredPricing,
            effective_pricing_model: currentEffectivePricing,
            spot_recovery_state: waitingState,
          }),
        });
        await enqueueCloudVmWork({
          vm_id: row.id,
          action: "start",
          not_before: nextRetryAt,
          payload: {
            source: "shutdown_provider_wait",
            provider: providerId,
            // Still the same start: a newer intent supersedes it.
            intent_generation: row.payload?.intent_generation,
          },
        });
        logger.info("waiting for provider to stop interrupted host", {
          host_id: row.id,
          provider: providerId,
          provider_status: providerStatus,
          next_retry_at: nextRetryAt.toISOString(),
        });
        return;
      }
    }
    const stoppedFallbackShouldReturnToSpot =
      managedSpotRecovery &&
      desiredPricing === "spot" &&
      currentEffectivePricing === "on_demand" &&
      !spotStandardHoldIsActive(currentRecoveryState) &&
      // A host still recovering from an outage is not a stopped fallback host
      // being started again: keep recovering instead of "returning" to Spot.
      currentRecoveryState?.phase !== "retrying_spot" &&
      (row.status === "off" ||
        row.status === "stopped" ||
        runtimeProviderStatusIsStopped(runtime));
    const startMode =
      stoppedFallbackShouldReturnToSpot ||
      (managedSpotRecovery &&
        currentRecoveryState?.phase === "returning_to_spot")
        ? "return_to_spot"
        : managedSpotRecovery && currentEffectivePricing === "on_demand"
          ? "standard"
          : managedSpotRecovery
            ? "spot"
            : "normal";
    let nextRecoveryState = currentRecoveryState
      ? clearVerificationFields(currentRecoveryState)
      : undefined;
    if (managedSpotRecovery && startMode === "spot") {
      const activeMachineType =
        currentRecoveryState?.active_machine_type ??
        runtimeMachineType(runtime) ??
        machine.machine_type;
      nextRecoveryState = {
        ...(nextRecoveryState ?? { phase: "retrying_spot" }),
        phase: "retrying_spot",
        outage_started_at:
          nextRecoveryState?.outage_started_at ?? new Date().toISOString(),
        attempt: Number(nextRecoveryState?.attempt ?? 0) + 1,
        active_machine_type: activeMachineType,
        machine_type_attempt_started_at:
          nextRecoveryState?.machine_type_attempt_started_at ??
          nextRecoveryState?.outage_started_at ??
          new Date().toISOString(),
        spot_machine_types_tried:
          nextRecoveryState?.spot_machine_types_tried ??
          (activeMachineType ? [activeMachineType] : undefined),
      };
    } else if (managedSpotRecovery && startMode === "standard") {
      nextRecoveryState = {
        ...(nextRecoveryState ?? { phase: "running_standard_fallback" }),
        phase: "running_standard_fallback",
        outage_started_at:
          nextRecoveryState?.outage_started_at ?? new Date().toISOString(),
        fallback_started_at:
          nextRecoveryState?.fallback_started_at ?? new Date().toISOString(),
      };
    } else if (managedSpotRecovery && startMode === "return_to_spot") {
      // A return to Spot is a fresh attempt: earlier failures do not apply.
      const {
        fallback_rungs_tried: _tried,
        fallback_ladder_cycle: _cycle,
        ...returning
      } = nextRecoveryState ?? { phase: "returning_to_spot" as const };
      nextRecoveryState = {
        ...returning,
        phase: "returning_to_spot",
        outage_started_at:
          nextRecoveryState?.outage_started_at ?? new Date().toISOString(),
      };
      await logCloudVmEvent({
        vm_id: row.id,
        action: "spot_return_started",
        status: "success",
        provider: providerId,
      });
    }
    let effectivePricingForStart: HostPricingModel =
      startMode === "standard" ? "on_demand" : desiredPricing;
    const updateRecoveryRecord = async (state: HostSpotRecoveryState) => {
      const observedAt = new Date();
      const nextMetadata = withPricingAndRecoveryMetadata(
        setRuntimeObservedAt(row.metadata ?? {}, observedAt),
        {
          desired_pricing_model: desiredPricing,
          effective_pricing_model: effectivePricingForStart,
          spot_recovery_state: state,
        },
      );
      await updateHostRow(row.id, {
        status: "starting",
        last_seen: null,
        metadata: nextMetadata,
      });
      row.metadata = nextMetadata;
      return nextMetadata;
    };
    const promoteToStandardFallback = async (
      reason: string,
    ): Promise<"recreated" | "updated"> => {
      const fallbackState: HostSpotRecoveryState = {
        ...(nextRecoveryState ?? { phase: "running_standard_fallback" }),
        phase: "running_standard_fallback",
        outage_started_at:
          nextRecoveryState?.outage_started_at ?? new Date().toISOString(),
        fallback_started_at: new Date().toISOString(),
      };
      nextRecoveryState =
        clearVerificationFields(fallbackState) ?? fallbackState;
      if (providerId === "nebius") {
        if (
          row.metadata?.machine?.storage_mode === "persistent" &&
          !runtime?.metadata?.diskIds?.data
        ) {
          throw new Error(
            "standard fallback recreate is not safe for Nebius host without a preserved data disk",
          );
        }
        // Content origins stop resolving before the address can be released.
        await releaseHostContentDns(row);
        await entry.provider.deleteHost(runtime, creds, {
          preserveDataDisk: true,
        });
        effectivePricingForStart = "on_demand";
        const nextMetadata = metadataForNebiusRecreateFallback({
          metadata: row.metadata ?? {},
          runtime,
          desiredPricing,
          effectivePricing: effectivePricingForStart,
          state: nextRecoveryState,
        });
        row.metadata = nextMetadata;
        await updateHostRow(row.id, {
          status: "starting",
          last_seen: null,
          public_url: null,
          internal_url: null,
          metadata: nextMetadata,
        });
        await logCloudVmEvent({
          vm_id: row.id,
          action: "spot_restore_fallback_standard",
          status: "success",
          provider: providerId,
          runtime: { reason, mode: "recreate" },
        });
        await handleProvision({
          ...row,
          metadata: nextMetadata,
          status: "starting",
          public_url: null,
          internal_url: null,
        });
        return "recreated";
      }
      if (!entry.provider.setPricingModel || !recoveryPolicy) {
        throw new Error(
          `standard fallback is not supported for provider '${providerId}'`,
        );
      }
      // content DNS: the VM was preempted, so its address is already gone.
      await entry.provider.setPricingModel(runtime, "on_demand", creds);
      effectivePricingForStart = "on_demand";
      await updateRecoveryRecord(nextRecoveryState);
      await logCloudVmEvent({
        vm_id: row.id,
        action: "spot_restore_fallback_standard",
        status: "success",
        provider: providerId,
        runtime: { reason },
      });
      return "updated";
    };
    const promoteToAlternateSpotMachineType = async (): Promise<boolean> => {
      if (
        hostFundingMode(row) !== "site-funded" ||
        providerId !== "gcp" ||
        !entry.provider.setMachineType ||
        !recoveryPolicy ||
        !nextRecoveryState
      ) {
        return false;
      }
      const desiredMachineType = `${machine.machine_type ?? ""}`.trim();
      const activeMachineType =
        nextRecoveryState.active_machine_type ??
        runtimeMachineType(runtime) ??
        desiredMachineType;
      const tried = new Set(nextRecoveryState.spot_machine_types_tried ?? []);
      if (activeMachineType) tried.add(activeMachineType);
      const nextMachineType = gcpAlternateSpotMachineTypes({
        desiredMachineType,
        policy: recoveryPolicy,
      }).find((candidate) => !tried.has(candidate));
      if (!nextMachineType) return false;
      // content DNS: the VM was preempted, so its address is already gone.
      await entry.provider.setMachineType(runtime, nextMachineType, creds);
      tried.add(nextMachineType);
      nextRecoveryState = {
        ...nextRecoveryState,
        phase: "retrying_spot",
        attempt: 0,
        next_retry_at: undefined,
        active_machine_type: nextMachineType,
        machine_type_attempt_started_at: new Date().toISOString(),
        spot_machine_types_tried: Array.from(tried),
      };
      await updateRecoveryRecord(nextRecoveryState);
      await logCloudVmEvent({
        vm_id: row.id,
        action: "spot_restore_alternate_machine_type",
        status: "success",
        provider: providerId,
        runtime: {
          from_machine_type: activeMachineType,
          to_machine_type: nextMachineType,
        },
      });
      return true;
    };
    if (managedSpotRecovery && nextRecoveryState) {
      await updateRecoveryRecord(nextRecoveryState);
    } else {
      const observedAt = new Date();
      const nextMetadata = setRuntimeObservedAt(row.metadata ?? {}, observedAt);
      await updateHostRow(row.id, {
        status: "starting",
        last_seen: null,
        metadata: nextMetadata,
      });
      row.metadata = nextMetadata;
    }
    let runtimeForStart = runtime;
    try {
      const { baseUrl } = await resolveLaunchpadBootstrapUrl({
        preferCurrentBay: true,
        requirePublic: providerId !== "self-host" && providerId !== "local",
      });
      const token = await createProjectHostBootstrapToken(row.id);
      const startupScript = await buildCloudInitStartupScript(
        row,
        token.token,
        baseUrl,
        undefined,
      );
      runtimeForStart = {
        ...runtime,
        metadata: {
          ...(runtime.metadata ?? {}),
          startup_script: startupScript,
        },
      };
    } catch (err) {
      logger.warn("handleStart: failed preparing startup script refresh", {
        host_id: row.id,
        provider: providerId,
        err,
      });
    }
    const startProviderHost = async () => {
      const fault = injectedStartFault({
        host_id: row.id,
        pricing: effectivePricingForStart,
        machine_type:
          nextRecoveryState?.active_machine_type ??
          runtimeMachineType(runtime) ??
          `${machine.machine_type ?? ""}`.trim(),
      });
      if (fault) throw new Error(`injected start fault: ${fault}`);
      await entry.provider.startHost(runtimeForStart, creds, {
        // a billing rescue only takes final backups before a drain
        allow_preemptible: row.payload?.billing_rescue === true,
        // the pricing the host is billed for, applied to a stopped instance
        pricing_model: effectivePricingForStart,
      });
    };
    // When the attempted Spot start (or a return to Spot) fails for lack of
    // capacity or quota, walk: standard on the desired type, then Spot and
    // standard on core-equivalent types of other families. Never throws: the
    // host is either starting on some rung, or a full retry is scheduled.
    // "handled" means provisioning took over (Nebius recreate).
    const startViaFallbackLadder = async ({
      failed,
      reason,
    }: {
      failed: LadderRung;
      reason: string;
    }): Promise<"started" | "scheduled" | "handled"> => {
      const now = () => new Date().toISOString();
      const desiredMachineType = `${machine.machine_type ?? ""}`.trim();
      const scheduleRetry = async (
        retryReason: string,
        backoffStep?: number,
      ) => {
        try {
          await scheduleSpotRetry({
            row,
            provider: providerId,
            policy: recoveryPolicy!,
            state: nextRecoveryState,
            reason: retryReason,
            backoff_step: backoffStep,
          });
        } catch (retryErr) {
          logger.warn("spot recovery: failed to schedule retry", {
            host_id: row.id,
            err: `${retryErr}`,
          });
        }
        return "scheduled" as const;
      };
      if (providerId !== "gcp" || !recoveryPolicy || !desiredMachineType) {
        try {
          if ((await promoteToStandardFallback(reason)) === "recreated") {
            return "handled";
          }
          await startProviderHost();
          return "started";
        } catch (fallbackErr) {
          await logCloudVmEvent({
            vm_id: row.id,
            action: "spot_restore_retry_failed",
            status: "failure",
            provider: providerId,
            error: `${fallbackErr}`,
          });
          return await scheduleRetry(`standard-start-failed:${fallbackErr}`);
        }
      }
      const tried = new Set(nextRecoveryState?.fallback_rungs_tried ?? []);
      tried.add(rungKey(failed));
      const zone = `${runtime?.zone ?? machine.zone ?? ""}`.trim();
      const region = `${row.region ?? ""}`.trim();
      const vcpusByType = new Map<string, number>();
      let spotAlternates: string[] = [];
      let standardAlternates: string[] = [];
      // Other machine families change the host's hardware and cost, so only
      // site-funded hosts use them (as for configured Spot alternates).
      if (hostFundingMode(row) === "site-funded") {
        // Configured alternates never depend on catalog discovery, which is
        // most likely to fail exactly when the provider API is struggling.
        spotAlternates = [...recoveryPolicy.alternate_spot_machine_types];
        try {
          // Live list first: the cached catalog only has user-selectable
          // types, which leaves out whole families (e.g. c2d, n2-standard).
          let available: GcpMachineTypeEntry[] = [];
          try {
            available =
              (await entry.provider.listZoneMachineTypes?.(zone, creds)) ?? [];
          } catch (listErr) {
            logger.warn("spot recovery: unable to list zone machine types", {
              host_id: row.id,
              zone,
              err: `${listErr}`,
            });
          }
          if (!available.length) {
            available = await loadGcpZoneMachineTypes(zone);
          }
          const prices = await loadGcpCatalogPrices();
          for (const type of available) {
            if (type?.name && Number(type.guestCpus) > 0) {
              vcpusByType.set(type.name, Number(type.guestCpus));
            }
          }
          const desired = machineShape(
            available.find((type) => type?.name === desiredMachineType),
          );
          if (desired) {
            let gvnic = false;
            try {
              gvnic = !!(await entry.provider.instanceUsesGvnic?.(
                runtime,
                creds,
              ));
            } catch {
              // Assume virtio: never offer a family the NIC cannot run.
            }
            const families = allowedRecoveryFamilies({ gvnic });
            const pick = (pricing: HostPricingModel) =>
              alternateMachineTypes({
                desired,
                available,
                families,
                prices,
                region,
                pricing,
              }).map(({ machine_type }) => machine_type);
            spotAlternates = [...spotAlternates, ...pick("spot")];
            standardAlternates = pick("on_demand");
          }
        } catch (catalogErr) {
          logger.warn("spot recovery: unable to plan alternate machine types", {
            host_id: row.id,
            err: `${catalogErr}`,
          });
        }
      }
      let headroom: Record<string, number> | undefined;
      try {
        headroom = await entry.provider.regionalQuotaHeadroom?.(region, creds);
      } catch (quotaErr) {
        logger.warn("spot recovery: unable to read regional quota", {
          host_id: row.id,
          region,
          err: `${quotaErr}`,
        });
      }
      let currentMachineType = failed.machine_type;
      for (const rung of buildFallbackLadder({
        desired_machine_type: desiredMachineType,
        spot_alternates: spotAlternates,
        standard_alternates: standardAlternates,
        tried: [...tried],
      })) {
        const key = rungKey(rung);
        const vcpus =
          vcpusByType.get(rung.machine_type) ??
          customMachineVcpus(rung.machine_type) ??
          Number(machine.metadata?.cpu ?? 0);
        if (!rungFitsQuota({ rung, vcpus, headroom })) {
          tried.add(key);
          await logCloudVmEvent({
            vm_id: row.id,
            action: "fallback_rung_skipped",
            status: "skipped",
            provider: providerId,
            runtime: { ...rung, reason: "quota", vcpus },
          });
          continue;
        }
        try {
          if (rung.machine_type !== currentMachineType) {
            const fault = injectedStartFault({
              host_id: row.id,
              pricing: rung.pricing,
              machine_type: rung.machine_type,
              stage: "set_machine_type",
            });
            if (fault) throw new Error(`injected machine type fault: ${fault}`);
            await entry.provider.setMachineType!(
              runtimeForStart,
              rung.machine_type,
              creds,
            );
            currentMachineType = rung.machine_type;
          }
          await entry.provider.setPricingModel!(
            runtimeForStart,
            rung.pricing,
            creds,
          );
          effectivePricingForStart = rung.pricing;
          nextRecoveryState = {
            ...(nextRecoveryState ?? { phase: "retrying_spot" }),
            phase:
              rung.pricing === "on_demand"
                ? "running_standard_fallback"
                : "retrying_spot",
            outage_started_at: nextRecoveryState?.outage_started_at ?? now(),
            ...(rung.pricing === "on_demand"
              ? {
                  fallback_started_at:
                    nextRecoveryState?.fallback_started_at ?? now(),
                }
              : {}),
            active_machine_type: rung.machine_type,
            machine_type_attempt_started_at: now(),
            fallback_rungs_tried: [...tried],
          };
          await updateRecoveryRecord(nextRecoveryState);
          await startProviderHost();
          await logCloudVmEvent({
            vm_id: row.id,
            action:
              rung.pricing === "on_demand"
                ? "spot_restore_fallback_standard"
                : "spot_restore_alternate_machine_type",
            status: "success",
            provider: providerId,
            runtime: { ...rung, reason },
          });
          return "started";
        } catch (rungErr) {
          const kind = classifyStartFailure(rungErr);
          const retries = transientRetriesFor(nextRecoveryState, key) + 1;
          // A transient failure (possibly while switching to this option,
          // before it was persisted) leaves the option pending for the retry,
          // up to a limit.
          const retryOption =
            kind === "transient" && retries <= MAX_TRANSIENT_RETRIES_PER_OPTION;
          if (!retryOption) {
            tried.add(key);
          }
          await logCloudVmEvent({
            vm_id: row.id,
            action: "fallback_rung_failed",
            status: "failure",
            provider: providerId,
            runtime: { ...rung, kind },
            error: `${rungErr}`,
          });
          if (retryOption) {
            // Retry this option with growing backoff; the host is still down.
            nextRecoveryState = {
              ...(nextRecoveryState ?? { phase: "retrying_spot" }),
              phase: "retrying_spot",
              fallback_rungs_tried: [...tried],
              transient_retries: retries,
              transient_rung: key,
            };
            return await scheduleRetry(`${key}:${rungErr}`, retries);
          }
        }
      }
      // Every option is out of capacity or quota right now. Retry all of them
      // later, with backoff, and tell an admin: this host is down. Put the
      // instance back on its desired type and pricing so the next pass starts
      // from the top of the ladder, not from the last option tried.
      try {
        if (currentMachineType !== desiredMachineType) {
          await entry.provider.setMachineType!(
            runtimeForStart,
            desiredMachineType,
            creds,
          );
          currentMachineType = desiredMachineType;
        }
        await entry.provider.setPricingModel!(
          runtimeForStart,
          desiredPricing,
          creds,
        );
        effectivePricingForStart = desiredPricing;
        nextRecoveryState = {
          ...(nextRecoveryState ?? { phase: "retrying_spot" }),
          phase: "retrying_spot",
          active_machine_type: desiredMachineType,
        };
      } catch (resetErr) {
        logger.warn("spot recovery: unable to reset to the desired type", {
          host_id: row.id,
          err: `${resetErr}`,
        });
      }
      const cycle = (nextRecoveryState?.fallback_ladder_cycle ?? 0) + 1;
      const delayMs = exhaustedLadderRetryDelayMs(cycle);
      const retryAt = new Date(Date.now() + delayMs);
      nextRecoveryState = {
        ...(nextRecoveryState ?? { phase: "retrying_spot" }),
        fallback_rungs_tried: [],
        fallback_ladder_cycle: cycle,
        next_retry_at: retryAt.toISOString(),
      };
      await logCloudVmEvent({
        vm_id: row.id,
        action: "fallback_ladder_exhausted",
        status: "failure",
        provider: providerId,
        runtime: { tried: [...tried], cycle, retry_at: retryAt.toISOString() },
        error: reason,
      });
      try {
        await updateRecoveryRecord(nextRecoveryState);
        await enqueueCloudVmFollowUpWork({
          vm_id: row.id,
          action: "start",
          not_before: retryAt,
          payload: {
            source: "fallback_ladder_retry",
            provider: providerId,
            intent_generation: row.payload?.intent_generation,
          },
        });
      } catch (scheduleErr) {
        logger.warn("spot recovery: failed to schedule ladder retry", {
          host_id: row.id,
          err: `${scheduleErr}`,
        });
      }
      void adminAlert({
        subject: `Project host ${row.name ?? row.id} cannot start: every recovery option failed`,
        body: [
          `Host ${row.id} in ${zone} could not start on any machine type or pricing model.`,
          `Tried: ${[...tried].join(", ") || "(none)"}`,
          `Last error: ${reason}`,
          `Retrying all options at ${retryAt.toISOString()} (pass ${cycle}).`,
        ].join("\n\n"),
        dedupBySubject: true,
        dedupMinutes: 60,
      });
      return "scheduled";
    };
    try {
      if (managedSpotRecovery && startMode === "return_to_spot") {
        if (providerId === "nebius") {
          if (
            row.metadata?.machine?.storage_mode === "persistent" &&
            !runtime?.metadata?.diskIds?.data
          ) {
            throw new Error(
              "spot return recreate is not safe for Nebius host without a preserved data disk",
            );
          }
          // Content origins stop resolving before the address can be released.
          await releaseHostContentDns(row);
          await entry.provider.deleteHost(runtime, creds, {
            preserveDataDisk: true,
          });
          effectivePricingForStart = "spot";
          nextRecoveryState = {
            ...(nextRecoveryState ?? { phase: "returning_to_spot" }),
            phase: "returning_to_spot",
            outage_started_at:
              nextRecoveryState?.outage_started_at ?? new Date().toISOString(),
          };
          const nextMetadata = metadataForNebiusRecreateFallback({
            metadata: row.metadata ?? {},
            runtime,
            desiredPricing,
            effectivePricing: effectivePricingForStart,
            state: nextRecoveryState,
          });
          row.metadata = nextMetadata;
          await updateHostRow(row.id, {
            status: "starting",
            last_seen: null,
            public_url: null,
            internal_url: null,
            metadata: nextMetadata,
          });
          await handleProvision({
            ...row,
            metadata: nextMetadata,
            status: "starting",
            public_url: null,
            internal_url: null,
          });
          return;
        }
        if (!entry.provider.setPricingModel) {
          throw new Error(
            `spot return is not supported for provider '${providerId}'`,
          );
        }
        // Stopping can release the address: content origins go first.
        await releaseHostContentDns(row);
        await entry.provider.stopHost(runtimeForStart, creds);
        if (providerId === "gcp" || providerId === "hyperstack") {
          await waitForProviderStatus({
            entry,
            creds,
            runtime,
            desired: ["off", "stopped"],
          });
        }
        const desiredMachineType = `${machine.machine_type ?? ""}`.trim();
        if (
          providerId === "gcp" &&
          desiredMachineType &&
          entry.provider.setMachineType
        ) {
          // content DNS: released above, before stopHost.
          await entry.provider.setMachineType(
            runtimeForStart,
            desiredMachineType,
            creds,
          );
          nextRecoveryState = {
            ...(nextRecoveryState ?? { phase: "returning_to_spot" }),
            active_machine_type: desiredMachineType,
            machine_type_attempt_started_at: new Date().toISOString(),
            spot_machine_types_tried: [desiredMachineType],
          };
        }
        // content DNS: released above, before stopHost.
        await entry.provider.setPricingModel(runtimeForStart, "spot", creds);
        effectivePricingForStart = "spot";
        nextRecoveryState = {
          ...(nextRecoveryState ?? { phase: "returning_to_spot" }),
          phase: "returning_to_spot",
          outage_started_at:
            nextRecoveryState?.outage_started_at ?? new Date().toISOString(),
        };
        await updateRecoveryRecord(nextRecoveryState);
      } else if (
        managedSpotRecovery &&
        startMode === "spot" &&
        recoveryPolicy &&
        spotStandardHoldIsActive(nextRecoveryState)
      ) {
        if (
          (await promoteToStandardFallback(
            "rapid-preemption-circuit-breaker",
          )) === "recreated"
        ) {
          return;
        }
      } else if (
        managedSpotRecovery &&
        startMode === "spot" &&
        recoveryPolicy &&
        shouldFallbackToStandard({
          state: nextRecoveryState,
          policy: recoveryPolicy,
          now: new Date(),
        })
      ) {
        if (!(await promoteToAlternateSpotMachineType())) {
          if (
            (await promoteToStandardFallback("retry-window-exhausted")) ===
            "recreated"
          ) {
            return;
          }
        }
      }

      if (providerId === "nebius" && entry.provider.getInstance) {
        const desiredStartMetadata = withPricingAndRecoveryMetadata(
          row.metadata ?? {},
          {
            desired_pricing_model: desiredPricing,
            effective_pricing_model: effectivePricingForStart,
            spot_recovery_state: nextRecoveryState,
          },
        );
        const remote = await entry.provider.getInstance(runtimeForStart, creds);
        const desiredMachine = desiredStartMetadata.machine ?? {};
        const mismatch = nebiusRuntimeMismatch({
          desiredMachineType: desiredMachine.machine_type,
          desiredPlatform: desiredMachine.metadata?.platform,
          desiredPricing: effectivePricingForStart,
          remote,
        });
        if (mismatch) {
          if (
            row.metadata?.machine?.storage_mode === "persistent" &&
            !runtimeForStart?.metadata?.diskIds?.data
          ) {
            throw new Error(
              `Nebius runtime does not match host configuration (${mismatch}), and recreate is not safe without a preserved data disk`,
            );
          }
          logger.info("handleStart: recreating stale Nebius runtime", {
            host_id: row.id,
            instance_id: runtimeForStart?.instance_id,
            mismatch,
          });
          // Content origins stop resolving before the address can be released.
          await releaseHostContentDns(row);
          await entry.provider.deleteHost(runtimeForStart, creds, {
            preserveDataDisk: true,
          });
          const nextMetadata = metadataForNebiusRecreateFallback({
            metadata: desiredStartMetadata,
            runtime: runtimeForStart,
            desiredPricing,
            effectivePricing: effectivePricingForStart,
            state: nextRecoveryState,
          });
          row.metadata = nextMetadata;
          await updateHostRow(row.id, {
            status: "starting",
            last_seen: null,
            public_url: null,
            internal_url: null,
            metadata: nextMetadata,
          });
          await logCloudVmEvent({
            vm_id: row.id,
            action: "start",
            status: "success",
            provider: providerId,
            runtime: {
              reason: "nebius_runtime_mismatch",
              mismatch,
            },
          });
          await handleProvision({
            ...row,
            metadata: nextMetadata,
            status: "starting",
            public_url: null,
            internal_url: null,
          });
          return;
        }
      }

      await startProviderHost();
    } catch (err) {
      if (managedSpotRecovery && recoveryPolicy) {
        const failedRung: LadderRung = {
          pricing: effectivePricingForStart,
          machine_type:
            nextRecoveryState?.active_machine_type ??
            runtimeMachineType(runtime) ??
            `${machine.machine_type ?? ""}`.trim(),
        };
        if (startMode === "return_to_spot") {
          await logCloudVmEvent({
            vm_id: row.id,
            action: "spot_return_failed",
            status: "failure",
            provider: providerId,
            error: `${err}`,
          });
          const outcome = await startViaFallbackLadder({
            failed: failedRung,
            reason: `spot-return-failed:${err}`,
          });
          if (outcome !== "started") {
            if (outcome === "scheduled") {
              await bumpReconcile(providerId, DEFAULT_INTERVALS.running_ms);
            }
            return;
          }
        } else if (
          classifyStartFailure(err) !== "transient" ||
          shouldFallbackToStandard({
            state: nextRecoveryState,
            policy: recoveryPolicy,
            now: new Date(),
          }) ||
          (startMode !== "spot" &&
            transientRetriesFor(nextRecoveryState, rungKey(failedRung)) >=
              MAX_TRANSIENT_RETRIES_PER_OPTION)
        ) {
          await logCloudVmEvent({
            vm_id: row.id,
            action: "spot_restore_retry_failed",
            status: "failure",
            provider: providerId,
            error: `${err}`,
          });
          const outcome = await startViaFallbackLadder({
            failed: failedRung,
            reason: `${failedRung.pricing}-start-failed:${err}`,
          });
          if (outcome !== "started") {
            if (outcome === "scheduled") {
              await bumpReconcile(providerId, DEFAULT_INTERVALS.running_ms);
            }
            return;
          }
        } else {
          await logCloudVmEvent({
            vm_id: row.id,
            action: "spot_restore_retry_failed",
            status: "failure",
            provider: providerId,
            error: `${err}`,
          });
          // Only Spot starts advance the attempt counter; retries of other
          // start modes need their own backoff, and must stay an outage
          // recovery rather than become a "return to Spot" next time.
          let backoffStep: number | undefined;
          if (startMode !== "spot") {
            const key = rungKey(failedRung);
            backoffStep = transientRetriesFor(nextRecoveryState, key) + 1;
            nextRecoveryState = {
              ...(nextRecoveryState ?? { phase: "retrying_spot" }),
              phase: "retrying_spot",
              transient_retries: backoffStep,
              transient_rung: key,
            };
          }
          await scheduleSpotRetry({
            row,
            provider: providerId,
            policy: recoveryPolicy,
            state: nextRecoveryState,
            reason: `${err}`,
            backoff_step: backoffStep,
          });
          await bumpReconcile(providerId, DEFAULT_INTERVALS.running_ms);
          return;
        }
      } else {
        throw err;
      }
    }
    let statusAfterStart:
      | "running"
      | "starting"
      | "off"
      | "stopped"
      | "error"
      | undefined;
    if (
      providerId === "gcp" ||
      providerId === "nebius" ||
      providerId === "hyperstack"
    ) {
      statusAfterStart = await waitForProviderStatus({
        entry,
        creds,
        runtime,
        desired: ["running"],
      });
      const normalizedStatus =
        statusAfterStart === "stopped" ? "off" : statusAfterStart;
      if (normalizedStatus !== "running") {
        if (managedSpotRecovery && recoveryPolicy) {
          if (
            shouldFallbackToStandard({
              state: nextRecoveryState,
              policy: recoveryPolicy,
              now: new Date(),
            })
          ) {
            if (await promoteToAlternateSpotMachineType()) {
              await scheduleSpotRetry({
                row,
                provider: providerId,
                policy: recoveryPolicy,
                state: nextRecoveryState,
                reason: `alternate-machine-provider-status:${normalizedStatus ?? "unknown"}`,
              });
              return;
            } else {
              if (
                (await promoteToStandardFallback(
                  `provider-status:${normalizedStatus ?? "unknown"}`,
                )) === "recreated"
              ) {
                return;
              }
            }
          } else {
            await scheduleSpotRetry({
              row,
              provider: providerId,
              policy: recoveryPolicy,
              state: nextRecoveryState,
              reason: `provider-status:${normalizedStatus ?? "unknown"}`,
            });
            await bumpReconcile(providerId, DEFAULT_INTERVALS.running_ms);
            return;
          }
        }
        const observedAtDone = new Date();
        const nextMetadataAfter = setRuntimeObservedAt(
          row.metadata ?? {},
          observedAtDone,
        );
        await updateHostRow(row.id, {
          status: normalizedStatus ?? "starting",
          metadata: nextMetadataAfter,
          last_seen: null,
        });
        row.metadata = nextMetadataAfter;
        await bumpReconcile(providerId, DEFAULT_INTERVALS.running_ms);
        return;
      }
    }
    const startedAt = new Date();
    const verificationState: HostSpotRecoveryState | undefined =
      managedSpotRecovery
        ? {
            ...(nextRecoveryState ?? { phase: "idle" }),
            phase:
              effectivePricingForStart === "on_demand"
                ? "running_standard_fallback"
                : startMode === "return_to_spot"
                  ? "returning_to_spot"
                  : "retrying_spot",
            verification_started_at: startedAt.toISOString(),
            verification_deadline_at: new Date(
              startedAt.getTime() + HOST_READY_VERIFY_DEADLINE_MS,
            ).toISOString(),
            ...(effectivePricingForStart === "on_demand"
              ? {
                  fallback_started_at:
                    nextRecoveryState?.fallback_started_at ??
                    new Date().toISOString(),
                }
              : {}),
          }
        : undefined;
    const observedAt = new Date();
    const nextMetadata = withPricingAndRecoveryMetadata(
      setRuntimeObservedAt(row.metadata ?? {}, observedAt),
      {
        desired_pricing_model: desiredPricing,
        effective_pricing_model: effectivePricingForStart,
        spot_recovery_state: verificationState ?? null,
      },
    );
    await updateHostRow(row.id, {
      status: "starting",
      metadata: nextMetadata,
      last_seen: null,
    });
    const nextRow = { ...row, status: "starting", metadata: nextMetadata };
    await reconcileRuntimeNetworkAfterStart(nextRow, providerId);
    await scheduleHostReadyVerification({
      row: nextRow,
      provider: providerId,
      started_at: startedAt,
      deadline_at: new Date(
        startedAt.getTime() + HOST_READY_VERIFY_DEADLINE_MS,
      ),
    });
    await bumpReconcile(providerId, DEFAULT_INTERVALS.running_ms);
    await logCloudVmEvent({
      vm_id: row.id,
      action: "start",
      status: "success",
      provider: providerId ?? machine.cloud,
      spec: machine,
      runtime,
    });
    return;
  }
  const observedAt = new Date();
  const nextMetadata = setRuntimeObservedAt(row.metadata ?? {}, observedAt);
  await updateHostRow(row.id, {
    status: "running",
    metadata: nextMetadata,
  });
  const nextRow = { ...row, status: "running", metadata: nextMetadata };
  await reconcileRuntimeNetworkAfterStart(nextRow, providerId);
  if (providerId) {
    await bumpReconcile(providerId, DEFAULT_INTERVALS.running_ms);
  }
  await logCloudVmEvent({
    vm_id: row.id,
    action: "start",
    status: "success",
    provider: providerId ?? machine.cloud,
    spec: machine,
    runtime,
  });
}

async function handleStop(row: any) {
  const machine: HostMachine = row.metadata?.machine ?? {};
  const runtime = row.metadata?.runtime;
  const providerId = normalizeProviderId(machine.cloud);
  // Content origins stop resolving before anything here can release the
  // host's address (stopping can release an ephemeral IP).  On failure the
  // stop fails and is retried, with the host and its address kept.
  await releaseHostContentDns(row);
  // Do not revoke bootstrap/master-conat tokens on stop: a stopped VM may
  // restart from the same persistent disk and must still authenticate.
  // Token revocation is handled on deprovision/delete.
  let supportsStop = true;
  let stopConfirmed = false;
  if (providerId && runtime?.instance_id) {
    const observedAt = new Date();
    const nextMetadata = setRuntimeObservedAt(row.metadata ?? {}, observedAt);
    await updateHostRow(row.id, {
      status: "stopping",
      last_seen: null,
      metadata: nextMetadata,
    });
    const { entry, creds } = await getProviderContext(providerId, {
      region: row.region,
    });
    const preservedNebiusDataDisk = runtime?.metadata?.diskIds?.data;
    if (
      providerId === "nebius" &&
      machine.storage_mode === "persistent" &&
      preservedNebiusDataDisk
    ) {
      // Nebius keeps stopped VMs and all of their compute/network quota
      // reservations. Project-host boot disks are disposable, so retain only
      // the project-data and optional shared scratch disks while the host is
      // off. A later start provisions a fresh VM around those disks.
      await entry.provider.deleteHost(runtime, creds, {
        preserveDataDisk: true,
      });
      if (await hasCloudflareTunnel()) {
        await deleteCloudflareTunnel({
          host_id: row.id,
          tunnel: row.metadata?.cloudflare_tunnel,
        });
      }
      if (
        row.metadata?.dns?.record_id &&
        row.metadata?.dns?.record_id !==
          row.metadata?.cloudflare_tunnel?.record_id &&
        (await hasDns())
      ) {
        await deleteHostDns({
          record_id: row.metadata.dns.record_id,
          name: row.metadata.dns.name,
        });
      }
      await removeHostSshKnownHostAlias({
        host_id: row.id,
        reason: "stop",
      });
      const nextMetadata = metadataForDetachedNebiusStop(row.metadata, runtime);
      await updateHostRow(row.id, {
        metadata: nextMetadata,
        status: "off",
        public_url: null,
        internal_url: null,
        ssh_server: null,
        last_seen: null,
      });
      await logCloudVmEvent({
        vm_id: row.id,
        action: "stop",
        status: "success",
        provider: providerId,
        spec: machine,
        runtime: {
          ...runtime,
          detached_instance: true,
          preserved_data_disk_id: preservedNebiusDataDisk,
        },
      });
      return;
    }
    supportsStop = entry.capabilities.supportsStop;
    await entry.provider.stopHost(runtime, creds);
    if (providerId === "nebius" || providerId === "hyperstack") {
      const waitedStatus = await waitForProviderStatus({
        entry,
        creds,
        runtime,
        desired: ["off", "stopped"],
      });
      const observedAtDone = new Date();
      const nextMetadataAfter = setRuntimeObservedAt(
        row.metadata ?? {},
        observedAtDone,
      );
      await updateHostRow(row.id, {
        status: waitedStatus ?? "stopping",
        metadata: nextMetadataAfter,
        last_seen: null,
      });
      stopConfirmed = waitedStatus === "off" || waitedStatus === "stopped";
    }
  }
  if (providerId === "hyperstack") {
    if (!stopConfirmed) {
      await bumpReconcile(providerId, DEFAULT_INTERVALS.running_ms);
      return;
    }
    if (!(await hasCloudflareTunnel()) && (await hasDns())) {
      await deleteHostDns({
        record_id: row.metadata?.dns?.record_id,
        name: row.metadata?.dns?.name,
      });
    }
    const nextMetadata = {
      ...(row.metadata ?? {}),
    };
    delete nextMetadata.runtime;
    delete nextMetadata.dns;
    delete nextMetadata.cloudflare_tunnel;
    await updateHostRow(row.id, {
      metadata: nextMetadata,
      status: "off",
      public_url: null,
      internal_url: null,
      last_seen: null,
    });
  } else if (providerId === "lambda") {
    const { entry, creds } = await getProviderContext(providerId, {
      region: row.region,
    });
    const gone = await waitForLambdaInstanceGone({ entry, creds, runtime });
    if (!gone) {
      await bumpReconcile(providerId, DEFAULT_INTERVALS.running_ms);
      return;
    }
    const nextMetadata = {
      ...(row.metadata ?? {}),
    };
    delete nextMetadata.runtime;
    delete nextMetadata.dns;
    delete nextMetadata.cloudflare_tunnel;
    await updateHostRow(row.id, {
      metadata: nextMetadata,
      status: "deprovisioned",
      public_url: null,
      internal_url: null,
      last_seen: null,
    });
  } else if (providerId && !supportsStop) {
    // Providers without a stop state (e.g., Lambda) should be treated as
    // deprovisioned when "stop" is requested.
    const nextMetadata = {
      ...(row.metadata ?? {}),
    };
    delete nextMetadata.runtime;
    delete nextMetadata.dns;
    delete nextMetadata.cloudflare_tunnel;
    await updateHostRow(row.id, {
      metadata: nextMetadata,
      status: "deprovisioned",
      public_url: null,
      internal_url: null,
      last_seen: null,
    });
  } else {
    if (providerId === "nebius" && !stopConfirmed) {
      if (providerId) {
        await bumpReconcile(providerId, DEFAULT_INTERVALS.running_ms);
      }
      return;
    }
    const observedAt = new Date();
    const nextMetadata = setRuntimeObservedAt(row.metadata ?? {}, observedAt);
    await updateHostRow(row.id, {
      status: "off",
      metadata: nextMetadata,
    });
  }
  await logCloudVmEvent({
    vm_id: row.id,
    action: "stop",
    status: "success",
    provider: providerId ?? machine.cloud,
    spec: machine,
    runtime,
  });
}

async function handleRestart(
  row: any,
  mode: "reboot" | "hard",
  payload?: { prior_status?: string },
) {
  const machine: HostMachine = row.metadata?.machine ?? {};
  const runtime = row.metadata?.runtime;
  const providerId = normalizeProviderId(machine.cloud);
  logger.debug("handleRestart: begin", {
    host_id: row.id,
    provider: providerId ?? machine.cloud,
    mode,
    runtime,
  });
  if (!providerId) {
    await updateHostRow(row.id, { status: "running", last_seen: new Date() });
    return;
  }
  if (!runtime?.instance_id) {
    throw new Error("host is not provisioned");
  }
  const { entry, creds } = await getProviderContext(providerId, {
    region: row.region,
  });
  const provider = entry.provider;
  const refusal = await provider.startRefusal?.(runtime, creds);
  if (refusal) {
    // Checked before this worker marks it restarting or releases its DNS:
    // nothing changed on the VM. Put back the status the host had before the
    // restart request (running or error) and record why, so the action
    // doesn't stay pending. last_seen stays as the request left it (null):
    // it means a project-host heartbeat, and the app may be down, so only
    // the next heartbeat may make the host placeable again.
    logger.warn("handleRestart: provider refuses to restart this host", {
      host_id: row.id,
      provider: providerId,
      refusal,
    });
    if (row.status === "restarting") {
      await updateHostRow(row.id, {
        status: payload?.prior_status === "error" ? "error" : "running",
      });
    }
    await logCloudVmEvent({
      vm_id: row.id,
      action: mode === "hard" ? "hard_restart" : "restart",
      status: "failure",
      provider: providerId,
      spec: machine,
      runtime,
      error: refusal,
    });
    return;
  }
  let runtimeForRestart = runtime;
  try {
    const { baseUrl } = await resolveLaunchpadBootstrapUrl({
      preferCurrentBay: true,
      requirePublic: providerId !== "self-host" && providerId !== "local",
    });
    const token = await createProjectHostBootstrapToken(row.id);
    const startupScript = await buildCloudInitStartupScript(
      row,
      token.token,
      baseUrl,
      undefined,
    );
    runtimeForRestart = {
      ...runtime,
      metadata: {
        ...(runtime.metadata ?? {}),
        startup_script: startupScript,
      },
    };
  } catch (err) {
    logger.warn("handleRestart: failed preparing startup script refresh", {
      host_id: row.id,
      provider: providerId,
      err,
    });
  }
  const observedAt = new Date();
  const nextMetadata = setRuntimeObservedAt(row.metadata ?? {}, observedAt);
  await updateHostRow(row.id, {
    status: "restarting",
    last_seen: null,
    metadata: nextMetadata,
  });
  // A restart can change the host's address (a hard restart, or a stop and
  // start), so its content origins stop resolving first; the runtime refresh
  // after the restart restores them.  After "restarting" is set, so a sync
  // can't recreate the record in between (it refuses while restarting).
  await releaseHostContentDns(row);
  if (mode === "hard") {
    if (provider.hardRestartHost) {
      await provider.hardRestartHost(runtimeForRestart, creds);
    } else if (provider.restartHost) {
      await provider.restartHost(runtimeForRestart, creds);
    } else if (entry.capabilities.supportsStop) {
      await provider.stopHost(runtimeForRestart, creds);
      await provider.startHost(runtimeForRestart, creds);
    } else {
      throw new Error("hard reboot not supported");
    }
  } else {
    if (provider.restartHost) {
      await provider.restartHost(runtimeForRestart, creds);
    } else if (entry.capabilities.supportsStop) {
      await provider.stopHost(runtimeForRestart, creds);
      await provider.startHost(runtimeForRestart, creds);
    } else if (provider.hardRestartHost) {
      await provider.hardRestartHost(runtimeForRestart, creds);
    } else {
      throw new Error("reboot not supported");
    }
  }
  const observedAtComplete = new Date();
  const nextMetadataComplete = setRuntimeObservedAt(
    row.metadata ?? {},
    observedAtComplete,
  );
  await updateHostRow(row.id, {
    status: "running",
    metadata: nextMetadataComplete,
  });
  await scheduleRuntimeRefresh(
    { ...row, metadata: nextMetadataComplete },
    { force: providerId === "gcp" },
  );
  await bumpReconcile(providerId, DEFAULT_INTERVALS.running_ms);
  await logCloudVmEvent({
    vm_id: row.id,
    action: mode === "hard" ? "hard_restart" : "restart",
    status: "success",
    provider: providerId,
    spec: machine,
    runtime,
  });
}

async function handleDelete(row: any) {
  const machine: HostMachine = row.metadata?.machine ?? {};
  const runtime = row.metadata?.runtime;
  const providerId = normalizeProviderId(machine.cloud);
  // Content origins stop resolving before the VM and its address go; on
  // failure the delete fails and is retried.
  await releaseHostContentDns(row);
  await revokeProjectHostTokensForHost(row.id, { purpose: "bootstrap" });
  await revokeProjectHostTokensForHost(row.id, { purpose: "master-conat" });
  await removeHostSshKnownHostAlias({
    host_id: row.id,
    reason: "delete",
  });
  if (providerId && runtime?.instance_id) {
    const { entry, creds } = await getProviderContext(providerId, {
      region: row.region,
    });
    await entry.provider.deleteHost(runtime, creds);
  }
  if (await hasCloudflareTunnel()) {
    await deleteCloudflareTunnel({
      host_id: row.id,
      tunnel: row.metadata?.cloudflare_tunnel,
    });
  }
  if (
    row.metadata?.dns?.record_id &&
    row.metadata?.dns?.record_id !==
      row.metadata?.cloudflare_tunnel?.record_id &&
    (await hasDns())
  ) {
    await deleteHostDns({
      record_id: row.metadata?.dns?.record_id,
      name: row.metadata?.dns?.name,
    });
  }
  await logCloudVmEvent({
    vm_id: row.id,
    action: "delete",
    status: "success",
    provider: providerId ?? machine.cloud,
    spec: machine,
    runtime,
  });
  // set the project host to a deprovisioned state, which means all
  // the data stored there is definitely gone and no dns is setup.
  const nextMetadata = clearDeletedProviderDiskIdentity(
    row.metadata ?? {},
    providerId,
  );
  delete nextMetadata.runtime;
  delete nextMetadata.dns;
  delete nextMetadata.cloudflare_tunnel;
  delete nextMetadata.runtime_deployments;
  await clearProjectHostRuntimeDeployments({
    scope_type: "host",
    host_id: row.id,
  });
  await updateHostRow(row.id, {
    metadata: nextMetadata,
    status: "deprovisioned",
    public_url: null,
    internal_url: null,
    ssh_server: null,
    last_seen: null,
  });
}

async function handleRefreshRuntime(row: any) {
  const host = row;
  const runtime = host.metadata?.runtime;
  if (!runtime?.instance_id) return;
  const machine: HostMachine = host.metadata?.machine ?? {};
  const selfHostMode = machine?.metadata?.self_host_mode;
  const effectiveSelfHostMode =
    machine?.cloud === "self-host" && !selfHostMode ? "local" : selfHostMode;
  const isLocalSelfHost =
    machine?.cloud === "self-host" && effectiveSelfHostMode === "local";
  if (isLocalSelfHost) return;
  const { project_hosts_route_mode: routeMode } = await getServerSettings();
  const force = !!row.payload?.force;
  const providerId = normalizeProviderId(host.metadata?.machine?.cloud);
  const needsGcpNetworkRepair =
    providerId === "gcp" &&
    (!`${runtime.private_ip ?? ""}`.trim() ||
      !resolveInternalUrlForHost(host, {
        publicUrl: host.public_url,
        routeMode,
      }));
  if (runtime.public_ip && !force && !needsGcpNetworkRepair) return;
  logger.debug("handleRefreshRuntime", {
    host_id: host.id,
    provider: providerId ?? host.metadata?.machine?.cloud,
    instance_id: runtime.instance_id,
    attempt: row.payload?.attempt ?? 0,
    force,
  });
  logger.info("handleRefreshRuntime: attempt", {
    host_id: host.id,
    provider: providerId ?? host.metadata?.machine?.cloud,
    instance_id: runtime.instance_id,
    attempt: row.payload?.attempt ?? 0,
    force,
  });
  const network = await refreshRuntimeNetworkInfo(host);
  if (network?.instance_missing) {
    const observedAt = new Date().toISOString();
    await updateHostRow(host.id, {
      metadata: {
        ...(host.metadata ?? {}),
        runtime: {
          ...runtime,
          public_ip: undefined,
          private_ip: undefined,
          internal_hostname: undefined,
          provider_status: "missing",
          observed_at: observedAt,
        },
      },
      last_seen: null,
    });
    logger.warn("handleRefreshRuntime: provider instance is missing", {
      host_id: host.id,
      provider: providerId ?? host.metadata?.machine?.cloud,
      instance_id: runtime.instance_id,
    });
    if (providerId) {
      await bumpReconcile(providerId, 1_000);
    }
    return;
  }
  if (
    !network?.public_ip &&
    !network?.private_ip &&
    !network?.internal_hostname
  ) {
    const attempt = Number(row.payload?.attempt ?? 0);
    logger.debug("handleRefreshRuntime: still missing", {
      host_id: host.id,
      provider: providerId ?? host.metadata?.machine?.cloud,
      instance_id: runtime.instance_id,
      attempt,
    });
    if (attempt < 12) {
      await enqueueCloudVmWorkOnce({
        vm_id: host.id,
        action: "refresh_runtime",
        not_before: new Date(Date.now() + 10_000),
        payload: {
          provider: providerId ?? host.metadata?.machine?.cloud,
          attempt: attempt + 1,
        },
      });
    }
    return;
  }
  logger.info("handleRefreshRuntime: obtained", {
    host_id: host.id,
    provider: host.metadata?.machine?.cloud,
    instance_id: runtime.instance_id,
    network,
  });
  const mappedProviderStatus = network?.mapped_status as
    | "running"
    | "starting"
    | "off"
    | "stopped"
    | "error"
    | undefined;
  const nextMetadata = {
    ...(host.metadata ?? {}),
    runtime: {
      ...runtime,
      ...(network?.public_ip ? { public_ip: network.public_ip } : {}),
      ...(network?.private_ip ? { private_ip: network.private_ip } : {}),
      ...(network?.internal_hostname
        ? { internal_hostname: network.internal_hostname }
        : {}),
      ...(network?.provider_status
        ? { provider_status: network.provider_status }
        : {}),
    },
  };
  if (mappedProviderStatus && mappedProviderStatus !== "running") {
    const nextStatus =
      mappedProviderStatus === "stopped" ? "off" : mappedProviderStatus;
    await updateHostRow(host.id, {
      metadata: nextMetadata,
      status: nextStatus,
      last_seen: null,
    });
    const nextHost = {
      ...host,
      status: nextStatus,
      metadata: nextMetadata,
    };
    if (
      providerId &&
      nextStatus === "off" &&
      shouldAutoRestoreInterruptedSpotHost(nextHost)
    ) {
      // Automatic restore: refused if the host is wanted stopped by now.
      await recoverHostToRunning({
        host_id: host.id,
        enqueue: async (client, intent_generation) =>
          await enqueueCloudVmWorkOnce(
            {
              vm_id: host.id,
              action: "start",
              payload: {
                source: "refresh_runtime",
                reason: network?.provider_status
                  ? `provider-status:${network.provider_status}`
                  : "provider-offline",
                intent_generation,
              },
            },
            { inTransaction: client },
          ),
      });
      await bumpReconcile(providerId, 1000);
    } else if (providerId) {
      await bumpReconcile(providerId, DEFAULT_INTERVALS.running_ms);
    }
    await logCloudVmEvent({
      vm_id: host.id,
      action: "refresh_runtime",
      status: "success",
      provider: providerId ?? host.metadata?.machine?.cloud,
      runtime: {
        ...runtime,
        ...(network?.public_ip ? { public_ip: network.public_ip } : {}),
        ...(network?.private_ip ? { private_ip: network.private_ip } : {}),
        ...(network?.internal_hostname
          ? { internal_hostname: network.internal_hostname }
          : {}),
        ...(network?.provider_status
          ? { provider_status: network.provider_status }
          : {}),
      },
    });
    return;
  }
  const previousIp = `${runtime.public_ip ?? ""}`.trim() || undefined;
  const publicUrl =
    (network?.public_ip
      ? maybeReplaceIpInUrl(host.public_url, previousIp, network.public_ip)
      : undefined) ??
    host.public_url ??
    (network?.public_ip ? `http://${network.public_ip}` : undefined);
  const internalUrl =
    resolveInternalUrlForHost(
      {
        ...host,
        metadata: nextMetadata,
      },
      {
        publicUrl,
        routeMode,
      },
    ) ??
    (network?.public_ip
      ? maybeReplaceIpInUrl(host.internal_url, previousIp, network.public_ip)
      : undefined) ??
    host.internal_url ??
    (network?.public_ip ? `http://${network.public_ip}` : undefined);
  const nextStatus = host.status;
  await updateHostRow(host.id, {
    metadata: nextMetadata,
    public_url: publicUrl,
    internal_url: internalUrl,
    ssh_server: runtimeSshServer(host, nextMetadata.runtime),
    status: nextStatus,
  });
  const nextHost = {
    ...host,
    status: nextStatus,
    metadata: nextMetadata,
    public_url: publicUrl,
    internal_url: internalUrl,
    ssh_server: runtimeSshServer(host, nextMetadata.runtime),
  };
  await ensureDnsForHost(nextHost);
  await logCloudVmEvent({
    vm_id: host.id,
    action: "refresh_runtime",
    status: "success",
    provider: providerId ?? host.metadata?.machine?.cloud,
    runtime: { ...runtime, ...network },
  });
}

async function handleVerifyHostReady(row: any) {
  const host = await loadHostRow(row.vm_id);
  if (!host) return;
  const providerId = normalizeProviderId(host.metadata?.machine?.cloud);
  const startedAtIso = `${row.payload?.started_at ?? ""}`.trim();
  const deadlineAtIso = `${row.payload?.deadline_at ?? ""}`.trim();
  const managedSpotRecovery = isSpotRecoveryManagedHost(host);
  const now = new Date();
  const state = managedSpotRecovery ? spotRecoveryState(host) : undefined;
  const verificationStartedAtIso =
    startedAtIso || `${state?.verification_started_at ?? ""}`.trim();
  const verificationStartedAt = verificationStartedAtIso
    ? new Date(verificationStartedAtIso)
    : undefined;
  const stableAt =
    verificationStartedAt && Number.isFinite(verificationStartedAt.getTime())
      ? new Date(verificationStartedAt.getTime() + HOST_READY_SPOT_STABLE_MS)
      : undefined;
  const operationalSinceStart = hostIsOperationalSince(host, startedAtIso);
  let providerObservation: ProviderReadyObservation | undefined;

  if (
    operationalSinceStart &&
    managedSpotRecovery &&
    providerId &&
    hostHeartbeatIsFresh(host, now)
  ) {
    providerObservation = await observeProviderReadyStatus({
      row: host,
      providerId,
    });
    const providerStopped = stoppedProviderStatus(providerObservation);
    const providerRunning =
      providerObservation?.mapped_status === "running" && !providerStopped;
    if (
      !providerStopped &&
      (!providerRunning || (stableAt && now < stableAt))
    ) {
      await enqueueCloudVmWork({
        vm_id: host.id,
        action: "verify_host_ready",
        not_before: new Date(Date.now() + HOST_READY_VERIFY_DELAY_MS),
        payload: {
          ...row.payload,
          provider: providerId,
        },
      });
      return;
    }
  }

  if (
    operationalSinceStart &&
    (!managedSpotRecovery ||
      (hostHeartbeatIsFresh(host, now) &&
        providerObservation?.mapped_status === "running" &&
        (!stableAt || now >= stableAt)))
  ) {
    if (isSpotRecoveryManagedHost(host)) {
      const policy = spotRecoveryPolicy(host);
      const effective = effectivePricingModel(host);
      const desired = desiredPricingModel(host);
      if (effective === "on_demand") {
        const fallbackState: HostSpotRecoveryState = clearVerificationFields({
          ...(state ?? { phase: "running_standard_fallback" }),
          phase: "running_standard_fallback",
          fallback_started_at:
            state?.fallback_started_at ?? new Date().toISOString(),
        }) ?? { phase: "running_standard_fallback" };
        const nextMetadata = withPricingAndRecoveryMetadata(
          clearHostLastErrorMetadata(host.metadata),
          {
            desired_pricing_model: desired,
            effective_pricing_model: effective,
            spot_recovery_state: fallbackState,
          },
        );
        await updateHostRow(host.id, { metadata: nextMetadata });
        if (policy) {
          await scheduleSpotProbe({
            row: { ...host, metadata: nextMetadata },
            provider: providerId ?? host.metadata?.machine?.cloud,
            not_before: new Date(
              standardFallbackProbeNotBeforeMs({
                state: fallbackState,
                policy,
              }),
            ),
          });
        }
      } else {
        const idleState = idleStateAfterSpotRecoverySuccess(state);
        const nextMetadata = withPricingAndRecoveryMetadata(
          clearHostLastErrorMetadata(host.metadata),
          {
            desired_pricing_model: desired,
            effective_pricing_model: effective,
            spot_recovery_state: idleState,
          },
        );
        await updateHostRow(host.id, { metadata: nextMetadata });
        const alternateMachineType = activeAlternateSpotMachineType(
          { ...host, metadata: nextMetadata },
          idleState,
        );
        if (policy && alternateMachineType) {
          const alternateStartedAt = state?.machine_type_attempt_started_at
            ? new Date(state.machine_type_attempt_started_at)
            : new Date();
          const alternateStartedAtMs = Number.isFinite(
            alternateStartedAt.getTime(),
          )
            ? alternateStartedAt.getTime()
            : Date.now();
          await scheduleSpotProbe({
            row: { ...host, metadata: nextMetadata },
            provider: providerId ?? host.metadata?.machine?.cloud,
            not_before: new Date(
              Math.max(
                Date.now(),
                alternateStartedAtMs + maxStandardRuntimeMs(policy),
              ),
            ),
          });
        }
        if (state?.phase === "returning_to_spot") {
          await logCloudVmEvent({
            vm_id: host.id,
            action: "spot_return_succeeded",
            status: "success",
            provider: providerId ?? host.metadata?.machine?.cloud,
          });
        }
      }
    }
    try {
      await enqueueRootfsPrepullForHost({
        row: host,
        source: "verify_host_ready",
      });
    } catch (err) {
      logger.warn("failed to queue RootFS pre-pull for ready host", {
        host_id: host.id,
        err,
      });
    }
    await reconcileDesiredPublicRouteAfterReady({
      host,
      providerId,
      verificationPayload: row.payload,
    });
    return;
  }

  if (providerId) {
    const observation =
      providerObservation ??
      (await observeProviderReadyStatus({
        row: host,
        providerId,
      }));
    const stoppedStatus = stoppedProviderStatus(observation);
    // Stopped on purpose (a user or admin stop, or a relocation) while the
    // start was still being verified: not an interruption to recover from.
    // The stop ends the recovery it was verifying; the next start must not
    // count this attempt or skip the machine types it tried.
    const endForIntentionalStop = async () => {
      logger.info("verify host ready: host was stopped on purpose", {
        host_id: host.id,
        provider: providerId,
        provider_status: observation?.provider_status,
      });
      await pool().query(
        `UPDATE project_hosts
            SET metadata = jsonb_set(metadata, '{spot_recovery_state}', $2::jsonb),
                updated=NOW()
          WHERE id=$1 AND deleted IS NULL
            AND metadata->>'desired_state' = 'stopped'`,
        [
          host.id,
          JSON.stringify(
            compactIdleSpotRecoveryState(
              host.metadata?.spot_recovery_state,
            ) ?? { phase: "idle" },
          ),
        ],
      );
    };
    if (
      stoppedStatus &&
      `${host.metadata?.desired_state ?? ""}`.trim() === "stopped"
    ) {
      await endForIntentionalStop();
      return;
    }
    if (stoppedStatus) {
      const providerStatusText =
        observation?.provider_status ??
        observation?.mapped_status ??
        stoppedStatus;
      const message = observation?.instance_missing
        ? "Cloud VM disappeared before the host became ready."
        : `Cloud VM reported ${providerStatusText} before the host became ready.`;
      logger.warn("verify host ready provider stopped before heartbeat", {
        host_id: host.id,
        provider: providerId,
        started_at: startedAtIso || undefined,
        status: stoppedStatus,
        provider_status: observation?.provider_status,
        instance_missing: observation?.instance_missing,
      });
      const nextMetadata = metadataForProviderStoppedBeforeReady({
        metadata: host.metadata ?? {},
        observation,
        message,
      });
      // The row was read before the provider call; a stop may have landed
      // since. Decide and write in one statement.
      if (
        !(await updateHostRowUnlessStopped(host.id, {
          status: stoppedStatus,
          metadata: nextMetadata,
          last_seen: null,
          ...(observation?.instance_missing || !observation?.public_ip
            ? { public_url: null, internal_url: null }
            : {}),
        }))
      ) {
        await endForIntentionalStop();
        return;
      }
      await logCloudVmEvent({
        vm_id: host.id,
        action: "verify_host_ready",
        status: "failure",
        provider: providerId,
        error: message,
        runtime: {
          provider_status: observation?.provider_status,
          mapped_status: observation?.mapped_status,
          instance_missing: observation?.instance_missing,
        },
      });
      const nextHost = {
        ...host,
        status: stoppedStatus,
        metadata: nextMetadata,
        last_seen: null,
      };
      const policy = spotRecoveryPolicy(nextHost);
      const state = spotRecoveryState(nextHost);
      if (stoppedStatus === "off" && policy && state) {
        if (
          shouldFallbackToStandard({
            state,
            policy,
            now: new Date(),
          })
        ) {
          nextMetadata.desired_state = "running";
          if (
            !(await transitionAndQueueRecoveryStart({
              host_id: host.id,
              updates: {
                status: "starting",
                metadata: nextMetadata,
                last_seen: null,
              },
              enqueue: async (client, intent_generation) =>
                await enqueueCloudVmWorkOnce(
                  {
                    vm_id: host.id,
                    action: "start",
                    payload: {
                      provider: providerId,
                      source: "verify_host_ready",
                      reason: providerStatusText
                        ? `provider-status:${providerStatusText}`
                        : "provider-stopped-before-ready",
                      intent_generation,
                    },
                  },
                  { inTransaction: client },
                ),
            }))
          ) {
            await endForIntentionalStop();
            return;
          }
          await bumpReconcile(providerId, 1000);
        } else {
          if (
            !(await scheduleSpotRetry({
              row: nextHost,
              provider: providerId,
              policy,
              state,
              reason: providerStatusText
                ? `provider-status:${providerStatusText}`
                : "provider-stopped-before-ready",
            }))
          ) {
            await endForIntentionalStop();
            return;
          }
          await bumpReconcile(providerId, DEFAULT_INTERVALS.running_ms);
        }
      }
      return;
    }
  }

  const deadlineAt = deadlineAtIso ? new Date(deadlineAtIso) : undefined;
  if (
    deadlineAt &&
    Number.isFinite(deadlineAt.getTime()) &&
    Date.now() >= deadlineAt.getTime()
  ) {
    logger.warn("verify host ready timed out", {
      host_id: host.id,
      provider: providerId ?? host.metadata?.machine?.cloud,
      started_at: startedAtIso || undefined,
      deadline_at: deadlineAtIso || undefined,
      status: host.status,
      last_seen: host.last_seen,
    });
    if (isSpotRecoveryManagedHost(host)) {
      const policy = spotRecoveryPolicy(host);
      const state = spotRecoveryState(host);
      if (
        policy &&
        effectivePricingModel(host) === "on_demand" &&
        state?.phase === "running_standard_fallback"
      ) {
        await scheduleSpotProbe({
          row: host,
          provider: providerId ?? host.metadata?.machine?.cloud,
          not_before: new Date(Date.now() + spotProbeIntervalMs(policy)),
        });
      }
    }
    throw new Error(
      `host did not become ready before the startup deadline (${deadlineAt.toISOString()})`,
    );
  }

  await enqueueCloudVmWork({
    vm_id: host.id,
    action: "verify_host_ready",
    not_before: new Date(Date.now() + HOST_READY_VERIFY_DELAY_MS),
    payload: {
      ...row.payload,
      provider: providerId ?? host.metadata?.machine?.cloud,
    },
  });
}

async function handlePrepullRootfs(row: any) {
  const host = await loadHostRow(row.vm_id);
  if (!host) return;

  const availability = computeHostOperationalAvailability(host);
  if (!availability.operational) {
    await logCloudVmEvent({
      vm_id: host.id,
      action: "prepull_rootfs",
      status: "skipped",
      provider: normalizeProviderId(host.metadata?.machine?.cloud),
      error:
        availability.reason_unavailable ??
        "host is not operational for RootFS pre-pull",
    });
    return;
  }

  const images = await listPrepullRootfsImages(host);
  if (!images.length) {
    await logCloudVmEvent({
      vm_id: host.id,
      action: "prepull_rootfs",
      status: "success",
      provider: normalizeProviderId(host.metadata?.machine?.cloud),
      spec: { images: [], count: 0 },
    });
    return;
  }

  const client = await getRoutedHostControlClient({
    host_id: host.id,
    timeout: HOST_ROOTFS_PREPULL_RPC_TIMEOUT_MS,
  });
  const results: Array<{ image: string; status: string; error?: string }> = [];
  for (const image of images) {
    try {
      try {
        await client.pullRootfsImage({ image });
      } catch (err) {
        const autoGrow = await maybeAutoGrowHostDiskForReservationFailure({
          host_id: host.id,
          err,
        });
        if (!autoGrow.grown) {
          throw err;
        }
        await client.pullRootfsImage({ image });
      }
      results.push({ image, status: "success" });
      await logCloudVmEvent({
        vm_id: host.id,
        action: "prepull_rootfs",
        status: "success",
        provider: normalizeProviderId(host.metadata?.machine?.cloud),
        spec: { image },
      });
    } catch (err) {
      const error = err instanceof Error ? err.message : `${err}`;
      results.push({ image, status: "failure", error });
      await logCloudVmEvent({
        vm_id: host.id,
        action: "prepull_rootfs",
        status: "failure",
        provider: normalizeProviderId(host.metadata?.machine?.cloud),
        spec: { image },
        error,
      });
    }
  }

  const failures = results.filter((result) => result.status !== "success");
  if (failures.length) {
    throw new Error(
      `failed to pre-pull ${failures.length}/${images.length} RootFS image(s): ${failures
        .map((failure) => `${failure.image}: ${failure.error ?? "failed"}`)
        .join("; ")}`,
    );
  }
}

async function handleProbeSpot(row: any) {
  const host = await loadHostRow(row.vm_id);
  if (!host) return;
  if (!isSpotRecoveryManagedHost(host)) return;
  // A relocation owns the host (preparing, in its window, or failed and
  // awaiting an admin) and resets Spot recovery after.
  if (hostLifecycleFenced(host.maintenance)) return;
  const policy = spotRecoveryPolicy(host);
  const state = spotRecoveryState(host);
  const currentEffectivePricing = effectivePricingModel(host);
  const alternateMachineType = activeAlternateSpotMachineType(host, state);
  if (currentEffectivePricing !== "on_demand" && !alternateMachineType) return;
  const providerId = normalizeProviderId(host.metadata?.machine?.cloud);
  if (!providerId || !policy) return;
  if (spotStandardHoldIsActive(state)) {
    await scheduleSpotProbe({
      row: host,
      provider: providerId,
      not_before: new Date(standardFallbackProbeNotBeforeMs({ state, policy })),
      after_current_probe: true,
    });
    return;
  }
  const { entry, creds } = await getProviderContext(providerId, {
    region: host.region,
  });
  if (!entry.provider.probeSpotAvailability) return;
  // A deferred return re-checks timing without paying for another probe VM,
  // as long as the last probe succeeded recently.
  const lastProbeMs = state?.last_probe_at
    ? Date.parse(state.last_probe_at)
    : NaN;
  const reuseRecentProbe =
    row.payload?.recheck_after_success === true &&
    state?.last_probe_result === "success" &&
    Number.isFinite(lastProbeMs) &&
    Date.now() - lastProbeMs < SPOT_RETURN_PROBE_REUSE_MS;
  let probingState: HostSpotRecoveryState = state ?? { phase: "probing_spot" };
  let available = true;
  if (!reuseRecentProbe) {
    probingState = {
      ...(state ?? { phase: "probing_spot" }),
      phase: "probing_spot",
      last_probe_at: new Date().toISOString(),
    };
    const probingMetadata = withPricingAndRecoveryMetadata(host.metadata, {
      desired_pricing_model: desiredPricingModel(host),
      effective_pricing_model: currentEffectivePricing,
      spot_recovery_state: probingState,
    });
    await updateHostRow(host.id, { metadata: probingMetadata });
    await logCloudVmEvent({
      vm_id: host.id,
      action: "spot_probe_started",
      status: "success",
      provider: providerId,
    });
    const spec = {
      ...(await buildHostSpec({ ...host, metadata: probingMetadata })),
      pricing_model: "spot" as const,
    };
    available = await entry.provider.probeSpotAvailability(spec, creds, {
      stableForMs: SPOT_PROBE_STABLE_MS,
    });
  }
  if (!available) {
    const failedState: HostSpotRecoveryState = {
      ...probingState,
      phase: alternateMachineType ? "idle" : "running_standard_fallback",
      last_probe_at: new Date().toISOString(),
      last_probe_result: "failure",
      last_probe_error: "spot probe failed",
    };
    const failedMetadata = withPricingAndRecoveryMetadata(host.metadata, {
      desired_pricing_model: desiredPricingModel(host),
      effective_pricing_model: currentEffectivePricing,
      spot_recovery_state: failedState,
    });
    await updateHostRow(host.id, { metadata: failedMetadata });
    await logCloudVmEvent({
      vm_id: host.id,
      action: "spot_probe_failed",
      status: "failure",
      provider: providerId,
      error: "spot probe failed",
    });
    await scheduleSpotProbe({
      row: { ...host, metadata: failedMetadata },
      provider: providerId,
      not_before: new Date(Date.now() + spotProbeIntervalMs(policy)),
      after_current_probe: true,
    });
    return;
  }
  const probeAt = reuseRecentProbe
    ? (state?.last_probe_at ?? new Date().toISOString())
    : new Date().toISOString();
  // Returning restarts the host: a planned interruption. Wait for a quiet
  // moment or the overnight window, bounded by the fallback runtime cap.
  const timing = spotReturnDecision({
    now: new Date(),
    region: host.region,
    fallback_started_at: alternateMachineType
      ? state?.machine_type_attempt_started_at
      : state?.fallback_started_at,
    max_fallback_runtime_ms: maxStandardRuntimeMs(policy),
    recently_active_projects: await countRecentlyActiveHostProjects(host.id),
  });
  if (!timing.return_now) {
    const deferredState: HostSpotRecoveryState = {
      ...probingState,
      phase: alternateMachineType ? "idle" : "running_standard_fallback",
      last_probe_at: probeAt,
      last_probe_result: "success",
    };
    delete deferredState.last_probe_error;
    await updateHostRow(host.id, {
      metadata: withPricingAndRecoveryMetadata(host.metadata, {
        desired_pricing_model: desiredPricingModel(host),
        effective_pricing_model: currentEffectivePricing,
        spot_recovery_state: deferredState,
      }),
    });
    await logCloudVmEvent({
      vm_id: host.id,
      action: "spot_return_deferred",
      status: "success",
      provider: providerId,
      runtime: { recheck_at: timing.recheck_at.toISOString() },
    });
    await scheduleSpotProbe({
      row: host,
      provider: providerId,
      not_before: timing.recheck_at,
      after_current_probe: true,
      payload: { recheck_after_success: true },
    });
    return;
  }
  const successState: HostSpotRecoveryState = {
    ...(probingState ?? { phase: "returning_to_spot" }),
    phase: "returning_to_spot",
    last_probe_at: probeAt,
    last_probe_result: "success",
  };
  delete successState.last_probe_error;
  const successMetadata = withPricingAndRecoveryMetadata(host.metadata, {
    desired_pricing_model: desiredPricingModel(host),
    effective_pricing_model: currentEffectivePricing,
    spot_recovery_state: successState,
  });
  // Returning to Spot restarts the host: never on top of a stop recorded
  // since this probe read the host.
  const returning = await transitionAndQueueRecoveryStart({
    host_id: host.id,
    updates: {
      metadata: successMetadata,
      status: "starting",
      last_seen: null,
    },
    enqueue: async (client, intent_generation) =>
      await enqueueCloudVmWorkOnce(
        {
          vm_id: host.id,
          action: "start",
          payload: {
            provider: providerId,
            source: "spot_probe_success",
            reason: "spot_probe_succeeded",
            intent_generation,
          },
        },
        { inTransaction: client },
      ),
  });
  if (!returning) {
    logger.info("spot probe: host is wanted stopped; not returning to Spot", {
      host_id: host.id,
    });
    return;
  }
  await logCloudVmEvent({
    vm_id: host.id,
    action: "spot_probe_succeeded",
    status: "success",
    provider: providerId,
    runtime: { return_reason: timing.reason },
  });
}

async function markHostError(
  row: any,
  err: unknown,
  opts?: { action?: string; originalRow?: any },
) {
  const message = err ? String(err) : "unknown error";
  const currentRow = (await loadHostRow(row.id)) ?? row;
  if (
    await observeStoppedStartFailure({
      action: opts?.action,
      row: currentRow,
      message,
    })
  ) {
    return;
  }
  if (
    shouldResetToStoppedAfterStartFailure({
      action: opts?.action,
      currentRow,
      originalRow: opts?.originalRow ?? row,
    })
  ) {
    await updateHostRow(row.id, {
      metadata: sanitizedMetadataForFailedStart({
        metadata: currentRow.metadata ?? {},
        message,
        originalRow: opts?.originalRow ?? row,
      }),
      status: "off",
      last_seen: null,
      public_url: null,
      internal_url: null,
    });
    return;
  }
  const nextMetadata = {
    ...(currentRow.metadata ?? {}),
    last_error: message,
    last_error_at: new Date().toISOString(),
  };
  await updateHostRow(row.id, {
    metadata: nextMetadata,
    status: "error",
    last_seen: null,
  });
}

function withHostSnapshotScopes(
  handlers: CloudVmWorkHandlers,
): CloudVmWorkHandlers {
  return Object.fromEntries(
    Object.entries(handlers).map(([action, handler]) => [
      action,
      async (row: any) => {
        // (work queued for a host whose provider is turned off is refused
        //  before anything is changed: no cleanup, no state or error write)
        const host = await loadHostRow(row.vm_id);
        if (host) assertHostProviderNotTurnedOff(host.metadata?.machine?.cloud);
        return await hostSnapshots.run(new Map(), () => handler(row));
      },
    ]),
  ) as CloudVmWorkHandlers;
}

export const cloudHostHandlers: CloudVmWorkHandlers = withHostSnapshotScopes({
  provision: async (row) => {
    const host = await loadHostRow(row.vm_id);
    if (!host) return;
    try {
      await handleProvision(host);
    } catch (err) {
      await markHostError(host, err, {
        action: "provision",
        originalRow: host,
      });
      throw err;
    }
  },
  start: async (row) => {
    const host = await loadHostRow(row.vm_id);
    if (!host) return;
    // A stop recorded before this start begins, or any newer intent, skips
    // it before handleStart's side effects. (A stop recorded while it runs
    // waits for it: lifecycle work for one host is serialized.)
    if (
      `${host.metadata?.desired_state ?? ""}`.trim() === "stopped" ||
      intentSuperseded(host, row.payload)
    ) {
      logger.info("skipping start: superseded by a newer intent", {
        host_id: host.id,
        source: row.payload?.source,
        reason: row.payload?.reason,
      });
      return;
    }
    try {
      await handleStart({ ...host, payload: row.payload });
    } catch (err) {
      await markHostError(host, err, { action: "start", originalRow: host });
      throw err;
    }
  },
  stop: async (row) => {
    const host = await loadHostRow(row.vm_id);
    if (!host) return;
    // A start (or another stop) requested after this stop was queued wins.
    if (intentSuperseded(host, row.payload)) {
      logger.info("skipping stop: superseded by a newer intent", {
        host_id: host.id,
        source: row.payload?.source,
      });
      return;
    }
    try {
      await handleStop(host);
    } catch (err) {
      await markHostError(host, err);
      throw err;
    }
  },
  restart: async (row) => {
    const host = await loadHostRow(row.vm_id);
    if (!host) return;
    if (intentSuperseded(host, row.payload)) return;
    try {
      await handleRestart(host, "reboot", row.payload);
    } catch (err) {
      await markHostError(host, err);
      throw err;
    }
  },
  hard_restart: async (row) => {
    const host = await loadHostRow(row.vm_id);
    if (!host) return;
    if (intentSuperseded(host, row.payload)) return;
    try {
      await handleRestart(host, "hard", row.payload);
    } catch (err) {
      await markHostError(host, err);
      throw err;
    }
  },
  delete: async (row) => {
    const host = await loadHostRow(row.vm_id);
    if (!host) return;
    try {
      await handleDelete(host);
    } catch (err) {
      await markHostError(host, err);
      throw err;
    }
  },
  refresh_runtime: async (row) => {
    const host = await loadHostRow(row.vm_id);
    if (!host) return;
    try {
      await handleRefreshRuntime({
        ...host,
        payload: row.payload,
      });
    } catch (err) {
      await markHostError(host, err);
      throw err;
    }
  },
  reconcile_dns: async (row) => {
    await handleHostDnsReconciliationWork(row);
  },
  verify_host_ready: async (row) => {
    try {
      await handleVerifyHostReady(row);
    } catch (err) {
      const host = await loadHostRow(row.vm_id);
      if (host) {
        await markHostError(host, err);
      }
      throw err;
    }
  },
  prepull_rootfs: async (row) => {
    try {
      await handlePrepullRootfs(row);
    } catch (err) {
      const host = await loadHostRow(row.vm_id);
      if (host) {
        await logCloudVmEvent({
          vm_id: host.id,
          action: "prepull_rootfs",
          status: "failure",
          provider: normalizeProviderId(host.metadata?.machine?.cloud),
          error: err instanceof Error ? err.message : `${err}`,
        });
      }
      throw err;
    }
  },
  probe_spot: async (row) => {
    try {
      await handleProbeSpot(row);
    } catch (err) {
      const host = await loadHostRow(row.vm_id);
      if (host) {
        await markHostError(host, err);
      }
      throw err;
    }
  },
  bootstrap: async (row) => {
    const host = await loadHostRow(row.vm_id);
    if (!host) return;
    try {
      await handleBootstrap(host);
    } catch (err) {
      const metadata = host.metadata ?? {};
      await updateHostRow(host.id, {
        metadata: {
          ...metadata,
          bootstrap: {
            status: "error",
            error: String(err),
            failed_at: new Date().toISOString(),
          },
        },
      });
      await markHostError(host, err);
      throw err;
    }
  },
});
