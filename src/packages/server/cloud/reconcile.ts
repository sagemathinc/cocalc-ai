// Cloud VM reconciliation loop.
//
// Periodically compare cloud reality vs. our DB state so we don't
// accidentally leave paid VMs running or show stale status in the UI
// for an unbounded amount of time.
//
// This runs in parallel with the work queue worker and uses Postgres
// advisory locks so multiple hubs can run safely without duplicating work.

import getLogger from "@cocalc/backend/logger";
import getPool, {
  type PoolClient,
  withSessionAdvisoryLock,
} from "@cocalc/database/pool";
import type { ProviderEntry, ProviderId } from "@cocalc/cloud";
import { getProviderContext, getProviderPrefix } from "./provider-context";
import { DisksClient } from "@google-cloud/compute";
import { NebiusClient } from "@cocalc/cloud/nebius/client";
import { enqueueCloudVmWorkOnce } from "./db";
import { getServerProvider, listServerProviders } from "./providers";
import { getServerSettings } from "@cocalc/database/settings/server-settings";
import { getNebiusRegionKeys } from "./nebius-credentials";
import {
  desiredPricingModel,
  effectivePricingModel,
  normalizeSpotRecoveryState,
  recordProviderSpotPreemption,
  shouldAutoRestoreInterruptedSpotHost,
  spotRecoveryPolicy,
  spotRecoveryState,
} from "./spot-restore";
import { recordHostAvailabilityFromSnapshot } from "@cocalc/server/hosts/availability";
import { hostOfflineFenced } from "@cocalc/server/hosts/maintenance";
import { recoverHostToRunning } from "@cocalc/server/hosts/desired-state";
import { releaseHostContentDns } from "./host-content-dns";
import adminAlert from "@cocalc/server/messages/admin-alert";

// The provider took a host's address away without a call from us (spot
// preemption, termination): remove its content-origin DNS now rather than at
// the sweeper's next run.  Best effort; the sweeper is the backstop.
async function releaseLostAddressContentDns(row: any): Promise<void> {
  // Reconcile sees stopped hosts on every pass: only call Cloudflare when a
  // record is recorded, or the host has just gone off.
  if (row?.metadata?.content_dns == null && row?.status === "off") return;
  try {
    await releaseHostContentDns(row);
  } catch (err) {
    logger.warn(
      "could not release project content DNS of a host that lost its address",
      {
        host_id: row?.id,
        err: `${err}`,
      },
    );
  }
}

export { shouldAutoRestoreInterruptedSpotHost } from "./spot-restore";

const logger = getLogger("server:cloud:reconcile");
const pool = () => getPool();

export const DEFAULT_INTERVALS = {
  // Guest shutdown notices are the fast path for Spot interruptions. This
  // provider poll is the independent fallback when the guest cannot report
  // before power is removed.
  running_ms: 60 * 1000,
  idle_ms: 30 * 60 * 1000,
  empty_ms: 3 * 60 * 60 * 1000,
};

type Intervals = typeof DEFAULT_INTERVALS;

export const PROVIDERS: ProviderId[] = listServerProviders()
  .map((provider) => provider.id)
  .filter((id) => id !== "local");

type Provider = ProviderId;

type ReconcileState = {
  last_run_at?: Date | null;
  next_run_at?: Date | null;
  last_error?: string | null;
};

type HostRow = {
  id: string;
  name?: string;
  status?: string;
  region?: string;
  metadata?: Record<string, any>;
  maintenance?: Record<string, any> | null;
  public_url?: string;
  internal_url?: string;
  ssh_server?: string | null;
  last_seen?: Date | string | null;
};

type RemoteInstance = {
  instance_id: string;
  name?: string;
  status?: string;
  zone?: string;
  public_ip?: string;
};

// Nebius is asked region by region.
type RegionAnswers = {
  // the regions in the site's settings
  configured: string[];
  // those of them that gave a list
  answered: string[];
};

type ProviderInstances = {
  instances: RemoteInstance[];
  // undefined if the provider was asked once, for everything
  regions?: RegionAnswers;
};

const RECONCILE_MISSING_CONFIRMATIONS = 2;
const RECONCILE_GRACE_MS = 2 * 60 * 1000;
const STALE_ACTIVE_RECOVERY_MS = 10 * 60 * 1000;
const FRESH_HOST_HEARTBEAT_MS = 2 * 60 * 1000;
const HOST_READY_VERIFICATION_PHASES = new Set([
  "retrying_spot",
  "returning_to_spot",
  "running_standard_fallback",
]);

type DiskStatus = "present" | "missing" | "unknown";

export type CloudOrphanInstance = {
  provider: Provider;
  category: "untracked" | "deleted-host" | "deprovisioned-host";
  instance_id: string;
  name?: string;
  status?: string;
  zone?: string;
  public_ip?: string;
  matched_host_id?: string;
  matched_host_name?: string;
  matched_host_status?: string;
  matched_host_deleted?: string | Date | null;
};

type KnownCloudHost = {
  id: string;
  name?: string;
  status?: string;
  deleted?: string | Date | null;
  metadata?: Record<string, any>;
};

const RESTORE_BLOCKING_PENDING_ACTIONS = [
  "start",
  "stop",
  "restart",
  "hard_restart",
  "delete",
  "deprovision",
  "force_deprovision",
  "provision",
  "bootstrap",
];

async function loadHosts(provider: Provider): Promise<HostRow[]> {
  const { rows } = await pool().query(
    `
      SELECT id, name, status, region, metadata, maintenance, public_url, internal_url, ssh_server, last_seen
      FROM project_hosts
      WHERE metadata->'machine'->>'cloud' = $1
        AND deleted IS NULL
    `,
    [provider],
  );
  return rows;
}

function recoveryActivityAt(state: Record<string, any>): number | undefined {
  for (const value of [
    state.verification_started_at,
    state.outage_started_at,
    state.last_preempted_at,
    state.machine_type_attempt_started_at,
  ]) {
    const timestamp = Date.parse(`${value ?? ""}`);
    if (Number.isFinite(timestamp)) return timestamp;
  }
}

export function closeStaleObservedSpotRecovery({
  row,
  provider_status,
  now = new Date(),
}: {
  row: HostRow;
  provider_status?: string;
  now?: Date;
}): Record<string, any> | undefined {
  if (provider_status !== "running") return;
  if (`${row.status ?? ""}` !== "running") return;
  if (desiredPricingModel(row) !== "spot") return;
  if (effectivePricingModel(row) !== "spot") return;
  const state = normalizeSpotRecoveryState(row.metadata?.spot_recovery_state);
  if (!state || !HOST_READY_VERIFICATION_PHASES.has(state.phase)) return;
  const activityAt = recoveryActivityAt(state);
  if (
    activityAt == null ||
    now.getTime() - activityAt < STALE_ACTIVE_RECOVERY_MS
  ) {
    return;
  }
  const lastSeenAt = new Date(row.last_seen ?? 0).getTime();
  if (
    !Number.isFinite(lastSeenAt) ||
    now.getTime() - lastSeenAt > FRESH_HOST_HEARTBEAT_MS
  ) {
    return;
  }
  return {
    phase: "idle",
    ...(state.outage_started_at
      ? { outage_started_at: state.outage_started_at }
      : {}),
    last_recovered_at: now.toISOString(),
    ...(state.attempt != null ? { attempt: state.attempt } : {}),
    ...(state.active_machine_type
      ? { active_machine_type: state.active_machine_type }
      : {}),
    ...(state.last_preempted_at
      ? { last_preempted_at: state.last_preempted_at }
      : {}),
    ...(state.standard_hold_until
      ? { standard_hold_until: state.standard_hold_until }
      : {}),
  };
}

async function loadKnownCloudHosts(
  provider: Provider,
): Promise<KnownCloudHost[]> {
  const { rows } = await pool().query(
    `
      SELECT id, name, status, deleted, metadata
      FROM project_hosts
      WHERE metadata->'machine'->>'cloud' = $1
    `,
    [provider],
  );
  return rows;
}

async function countHosts(provider: Provider): Promise<{
  total: number;
  running: number;
}> {
  const { rows } = await pool().query(
    `
      SELECT COUNT(*)::int AS total,
             COUNT(*) FILTER (WHERE status='running')::int AS running
      FROM project_hosts
      WHERE metadata->'machine'->>'cloud' = $1
        AND deleted IS NULL
    `,
    [provider],
  );
  return rows[0] ?? { total: 0, running: 0 };
}

function nextInterval(
  { total, running }: { total: number; running: number },
  intervals: Intervals = DEFAULT_INTERVALS,
) {
  if (total === 0) return intervals.empty_ms;
  if (running > 0) return intervals.running_ms;
  return intervals.idle_ms;
}

async function getReconcileState(provider: Provider): Promise<ReconcileState> {
  const { rows } = await pool().query(
    `
      SELECT last_run_at, next_run_at, last_error
      FROM cloud_reconcile_state
      WHERE provider=$1
    `,
    [provider],
  );
  return rows[0] ?? {};
}

async function setReconcileState(
  provider: Provider,
  opts: {
    last_run_at?: Date | null;
    next_run_at?: Date | null;
    last_error?: string | null;
  },
) {
  await pool().query(
    `
      INSERT INTO cloud_reconcile_state
        (provider, last_run_at, next_run_at, last_error, updated_at)
      VALUES ($1,$2,$3,$4, NOW())
      ON CONFLICT (provider)
      DO UPDATE SET
        last_run_at = EXCLUDED.last_run_at,
        next_run_at = EXCLUDED.next_run_at,
        last_error = EXCLUDED.last_error,
        updated_at = NOW()
    `,
    [
      provider,
      opts.last_run_at ?? null,
      opts.next_run_at ?? null,
      opts.last_error ?? null,
    ],
  );
}

export async function bumpReconcile(
  provider: Provider,
  interval_ms = DEFAULT_INTERVALS.running_ms,
) {
  const nextAt = new Date(Date.now() + interval_ms);
  await pool().query(
    `
      INSERT INTO cloud_reconcile_state
        (provider, next_run_at, updated_at)
      VALUES ($1, $2, NOW())
      ON CONFLICT (provider)
      DO UPDATE SET
        next_run_at = LEAST(
          COALESCE(cloud_reconcile_state.next_run_at, EXCLUDED.next_run_at),
          EXCLUDED.next_run_at
        ),
        last_error = NULL,
        updated_at = NOW()
    `,
    [provider, nextAt],
  );
}

async function withReconcileLock<T>(
  provider: Provider,
  fn: () => Promise<T>,
): Promise<T | undefined> {
  const lockKey = `cloud_reconcile:${provider}`;
  return await withSessionAdvisoryLock({ lockKey, fn });
}

// An answer that can't be the whole list is an error, not "there are no VMs".
async function listInstances(
  { entry, creds }: Awaited<ReturnType<typeof getProviderContext>>,
  prefix: string | undefined,
): Promise<RemoteInstance[]> {
  const instances = await entry.provider.listInstances!(creds, {
    strict: true,
    ...(prefix ? { namePrefix: prefix } : {}),
  });
  // (strict also lists rows without an id, which can't be matched with a host)
  return instances.filter(({ instance_id }) => !!instance_id);
}

async function listProviderInstances(
  provider: Provider,
  prefix: string | undefined,
): Promise<ProviderInstances | undefined> {
  if (provider === "nebius") {
    const settings = await getServerSettings();
    const configured = getNebiusRegionKeys(settings);
    if (configured.length) {
      const entries: RemoteInstance[] = [];
      const answered: string[] = [];
      for (const region of configured) {
        try {
          const context = await getProviderContext(provider, { region });
          if (!context.entry.provider.listInstances) {
            logger.warn("cloud reconcile: listInstances not implemented", {
              provider,
            });
            return undefined;
          }
          entries.push(...(await listInstances(context, prefix)));
          answered.push(region);
        } catch (err) {
          logger.warn("cloud reconcile: nebius listInstances failed", {
            provider,
            region,
            err,
          });
        }
      }
      return { instances: entries, regions: { configured, answered } };
    }
  }
  const context = await getProviderContext(provider);
  if (!context.entry.provider.listInstances) {
    logger.warn("cloud reconcile: listInstances not implemented", { provider });
    return undefined;
  }
  return { instances: await listInstances(context, prefix) };
}

function hostRegion(row: HostRow): string | undefined {
  return row.metadata?.runtime?.region ?? row.region ?? undefined;
}

// Whether a host's VM would be in the list if it existed. Not if its region gave
// no answer: then nothing is known about the VM.
function vmWouldBeListed(row: HostRow, regions?: RegionAnswers): boolean {
  if (!regions) return true;
  const { configured, answered } = regions;
  const region =
    hostRegion(row) ?? (configured.length === 1 ? configured[0] : undefined);
  return !!region && answered.includes(region);
}

// Such a region is never asked, so this doesn't pass by itself.
function tellAdminsOfRegionsWithoutSettings(
  provider: Provider,
  hosts: HostRow[],
  { configured }: RegionAnswers,
): void {
  const lost = hosts.filter((row) => {
    const region = hostRegion(row);
    return region ? !configured.includes(region) : configured.length > 1;
  });
  if (!lost.length) return;
  void adminAlert({
    subject: `Project hosts in a ${provider} region that isn't in the site settings`,
    body: [
      "The state of these hosts can't be looked up at the provider, so it is left as it was last seen:",
      lost
        .map((row) => `- ${row.id}: region ${hostRegion(row) ?? "not known"}`)
        .join("\n"),
      `Regions in the settings: ${configured.join(", ")}.`,
    ].join("\n\n"),
    dedupBySubject: true,
    dedupMinutes: 24 * 60,
  });
}

function parseLastActionAt(row: HostRow): Date | undefined {
  const value = row.metadata?.last_action_at;
  if (!value) return undefined;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

function getMissingCount(runtime: Record<string, any> | undefined): number {
  return Number(runtime?.metadata?.reconcile?.missing_count ?? 0);
}

function setMissingCount(
  runtime: Record<string, any>,
  count: number,
  now: Date,
): Record<string, any> {
  const metadata = runtime.metadata ?? {};
  const reconcile = metadata.reconcile ?? {};
  return {
    ...runtime,
    metadata: {
      ...metadata,
      reconcile: {
        ...reconcile,
        missing_count: count,
        last_missing_at: count ? now.toISOString() : undefined,
      },
    },
  };
}

export function classifyCloudOrphanInstances({
  provider,
  instances,
  hosts,
}: {
  provider: Provider;
  instances: RemoteInstance[];
  hosts: KnownCloudHost[];
}): CloudOrphanInstance[] {
  const hostByInstanceId = new Map<string, KnownCloudHost>();
  for (const host of hosts) {
    const instanceId = `${host.metadata?.runtime?.instance_id ?? ""}`.trim();
    if (instanceId) {
      hostByInstanceId.set(instanceId, host);
    }
  }
  const orphans: CloudOrphanInstance[] = [];
  for (const instance of instances) {
    const host = hostByInstanceId.get(instance.instance_id);
    let category: CloudOrphanInstance["category"] | undefined;
    if (!host) {
      category = "untracked";
    } else if (host.deleted) {
      category = "deleted-host";
    } else if (host.status === "deprovisioned") {
      category = "deprovisioned-host";
    }
    if (!category) continue;
    orphans.push({
      provider,
      category,
      instance_id: instance.instance_id,
      name: instance.name,
      status: instance.status,
      zone: instance.zone,
      public_ip: instance.public_ip,
      matched_host_id: host?.id,
      matched_host_name: host?.name,
      matched_host_status: host?.status,
      matched_host_deleted: host?.deleted ?? null,
    });
  }
  return orphans;
}

export async function listCloudOrphanInstances(provider: Provider): Promise<{
  orphans: CloudOrphanInstance[];
  // nothing is known about these
  regions_without_answer: string[];
}> {
  const prefix = await getProviderPrefix(provider);
  const listed = await listProviderInstances(provider, prefix);
  if (!listed) return { orphans: [], regions_without_answer: [] };
  const { instances, regions } = listed;
  const hosts = await loadKnownCloudHosts(provider);
  return {
    orphans: classifyCloudOrphanInstances({ provider, instances, hosts }),
    regions_without_answer: (regions?.configured ?? []).filter(
      (region) => !regions?.answered.includes(region),
    ),
  };
}

export async function hasPendingRestoreBlockingWork(
  vmId: string,
): Promise<boolean> {
  const { rows } = await pool().query<{ exists: boolean }>(
    `
      SELECT EXISTS(
        SELECT 1
        FROM cloud_vm_work
        WHERE vm_id=$1
          AND state IN ('queued','in_progress')
          AND action = ANY($2::text[])
      ) AS exists
    `,
    [vmId, RESTORE_BLOCKING_PENDING_ACTIONS],
  );
  return !!rows[0]?.exists;
}

export async function ensureHostReadyVerificationWork({
  provider,
  row,
  provider_status,
}: {
  provider: Provider;
  row: HostRow;
  provider_status?: string;
}): Promise<boolean> {
  if (provider_status !== "running") return false;
  const state = row.metadata?.spot_recovery_state;
  if (!HOST_READY_VERIFICATION_PHASES.has(`${state?.phase ?? ""}`)) {
    return false;
  }
  const startedAt = new Date(`${state?.verification_started_at ?? ""}`);
  const deadlineAt = new Date(`${state?.verification_deadline_at ?? ""}`);
  if (
    !Number.isFinite(startedAt.getTime()) ||
    !Number.isFinite(deadlineAt.getTime())
  ) {
    return false;
  }
  const workId = await enqueueCloudVmWorkOnce({
    vm_id: row.id,
    action: "verify_host_ready",
    payload: {
      provider,
      started_at: startedAt.toISOString(),
      deadline_at: deadlineAt.toISOString(),
    },
  });
  if (workId) {
    logger.warn("cloud reconcile: restored host readiness verification", {
      provider,
      host_id: row.id,
      recovery_phase: state.phase,
      verification_started_at: startedAt.toISOString(),
      verification_deadline_at: deadlineAt.toISOString(),
    });
  }
  return !!workId;
}

export async function dataDiskStatus(
  provider: Provider,
  row: HostRow,
  creds: any,
): Promise<DiskStatus> {
  const runtime = row.metadata?.runtime ?? {};
  const runtimeMeta = runtime.metadata ?? {};
  if (provider === "lambda") return "missing";
  if (provider === "self-host") return "unknown";
  if (provider === "gcp") {
    const zone =
      runtime.zone ??
      row.metadata?.machine?.zone ??
      runtimeMeta.zone ??
      row.metadata?.machine?.metadata?.zone;
    let diskName: string | undefined = runtimeMeta.data_disk_name;
    if (!diskName && runtimeMeta.data_disk_uri) {
      diskName = String(runtimeMeta.data_disk_uri).split("/").pop();
    }
    if (!zone || !diskName) return "unknown";
    const diskClient = new DisksClient(creds);
    try {
      await diskClient.get({ project: creds.projectId, zone, disk: diskName });
      return "present";
    } catch (err) {
      const message = String((err as any)?.message ?? err);
      const code = (err as any)?.code ?? (err as any)?.status;
      if (code === 404 || message.includes("was not found")) {
        return "missing";
      }
      logger.warn("cloud reconcile: gcp disk lookup failed", {
        host_id: row.id,
        disk: diskName,
        err,
      });
      return "unknown";
    }
  }
  if (provider === "nebius") {
    const diskId = runtimeMeta.diskIds?.data;
    if (!diskId) return "unknown";
    try {
      await using client = new NebiusClient(creds);
      const parentId = creds.parentId;
      if (!parentId) return "unknown";
      let pageToken = "";
      for (;;) {
        const res = await client.disks.list({
          parentId,
          pageSize: 999,
          pageToken,
        } as any);
        const match = (res.items ?? []).find(
          (disk) => disk.metadata?.id === diskId,
        );
        if (match) return "present";
        const nextToken = res.nextPageToken ?? "";
        if (!nextToken) return "missing";
        pageToken = nextToken;
      }
    } catch (err) {
      logger.warn("cloud reconcile: nebius disk lookup failed", {
        host_id: row.id,
        diskId,
        err,
      });
      return "unknown";
    }
  }
  return "unknown";
}

export async function updateHostFromProviderSnapshot(
  row: HostRow,
  updates: {
    status?: string;
    runtime?: Record<string, any> | null;
    spot_recovery_state?: Record<string, any>;
    public_url?: string | null;
    internal_url?: string | null;
  },
  // Optional connection, to write inside a caller's transaction.
  opts: { db?: Pick<PoolClient, "query"> } = {},
) {
  const db = opts.db ?? pool();
  if (updates.status !== undefined) {
    const stack = new Error().stack;
    logger.debug("status update", {
      host_id: row.id,
      status: updates.status,
      previous: row.status,
      source: "reconcile",
      stack,
    });
  }
  const sets: string[] = [];
  const params: any[] = [row.id];
  let idx = 2;
  if (updates.status) {
    sets.push(`status=$${idx++}`);
    params.push(updates.status);
  }
  let metadataExpression = "COALESCE(metadata,'{}'::jsonb)";
  if (updates.runtime !== undefined) {
    metadataExpression = `jsonb_set(${metadataExpression}, '{runtime}', $${idx++}::jsonb, true)`;
    params.push(JSON.stringify(updates.runtime));
  }
  if (updates.spot_recovery_state !== undefined) {
    metadataExpression = `jsonb_set(${metadataExpression}, '{spot_recovery_state}', $${idx++}::jsonb, true)`;
    params.push(JSON.stringify(updates.spot_recovery_state));
  }
  if (
    updates.runtime !== undefined ||
    updates.spot_recovery_state !== undefined
  ) {
    sets.push(`metadata = ${metadataExpression}`);
  }
  if (updates.public_url !== undefined) {
    sets.push(`public_url=$${idx++}`);
    params.push(updates.public_url);
  }
  if (updates.internal_url !== undefined) {
    sets.push(`internal_url=$${idx++}`);
    params.push(updates.internal_url);
  }
  const sshServer = runtimeSshServerForProviderReconcile(row, updates.runtime);
  if (sshServer !== undefined && sshServer !== row.ssh_server) {
    sets.push(`ssh_server=$${idx++}`);
    params.push(sshServer);
  }
  if (!sets.length) return;
  const where = ["id=$1", "deleted IS NULL"];
  const expectedInstanceId =
    `${row.metadata?.runtime?.instance_id ?? ""}`.trim();
  if (expectedInstanceId) {
    where.push(`metadata->'runtime'->>'instance_id'=$${idx++}`);
    params.push(expectedInstanceId);
  }
  const result = await db.query(
    `UPDATE project_hosts
        SET ${sets.join(", ")}, updated=NOW()
      WHERE ${where.join(" AND ")}
      RETURNING id`,
    params,
  );
  const updated = (result.rowCount ?? result.rows?.length ?? 0) > 0;
  if (!updated && expectedInstanceId) {
    logger.info("cloud reconcile: skipped stale provider snapshot", {
      host_id: row.id,
      expected_instance_id: expectedInstanceId,
    });
  }
  // Inside a caller's transaction the row may still roll back: the caller
  // records availability once it has committed.
  if (!opts.db) {
    await recordCommittedHostAvailability(row.id);
  }
  return updated;
}

async function recordCommittedHostAvailability(host_id: string) {
  const { rows } = await pool().query(
    `SELECT id, status, deleted, last_seen, metadata
       FROM project_hosts
      WHERE id=$1
      LIMIT 1`,
    [host_id],
  );
  if (rows[0]) {
    await recordHostAvailabilityFromSnapshot(rows[0], "cloud_reconcile");
  }
}

const updateHost = updateHostFromProviderSnapshot;

export function runtimeSshServerForProviderReconcile(
  row: Pick<HostRow, "metadata">,
  runtime: Record<string, any> | null | undefined,
): string | undefined {
  if (row.metadata?.machine?.cloud !== "gcp") {
    return undefined;
  }
  const publicIp = `${runtime?.public_ip ?? ""}`.trim();
  return publicIp ? `${publicIp}:2222` : undefined;
}

async function enqueueSpotRestore(
  provider: Provider,
  row: HostRow,
  nextRuntime: Record<string, any>,
  reason: string,
): Promise<boolean> {
  if (!shouldAutoRestoreInterruptedSpotHost(row)) return false;
  const now = new Date();
  const preemption =
    effectivePricingModel(row) === "spot"
      ? recordProviderSpotPreemption({
          state: spotRecoveryState(row),
          policy: spotRecoveryPolicy(row),
          now,
        })
      : undefined;
  const nextRecoveryState = preemption?.recorded
    ? {
        ...preemption.state,
        phase: "retrying_spot" as const,
        outage_started_at: now.toISOString(),
        active_machine_type:
          preemption.state.active_machine_type ??
          row.metadata?.machine?.machine_type,
      }
    : undefined;
  const runtimeMetadata = nextRuntime.metadata ?? {};
  const reconcileMetadata = runtimeMetadata.reconcile ?? {};
  let enqueued: string | undefined;
  // This row was read before the provider call: a stop recorded since (by
  // an admin or billing enforcement) must win. Marked wanted running and
  // queued in one transaction that refuses while it is wanted stopped.
  const restored = await recoverHostToRunning({
    host_id: row.id,
    write: async (client) => {
      await updateHost(
        row,
        {
          status: "starting",
          spot_recovery_state: nextRecoveryState,
          runtime: {
            ...nextRuntime,
            public_ip: undefined,
            metadata: {
              ...runtimeMetadata,
              reconcile: {
                ...reconcileMetadata,
                auto_restore_reason: reason,
                auto_restore_requested_at: new Date().toISOString(),
              },
            },
          },
        },
        { db: client },
      );
    },
    enqueue: async (client, intent_generation) => {
      enqueued = await enqueueCloudVmWorkOnce(
        {
          vm_id: row.id,
          action: "start",
          payload: {
            source: "cloud_reconcile",
            reason,
            intent_generation,
          },
        },
        { inTransaction: client },
      );
    },
  });
  if (!restored) {
    logger.info("cloud reconcile: host is wanted stopped; no auto-restore", {
      provider,
      host_id: row.id,
    });
    return false;
  }
  await recordCommittedHostAvailability(row.id);
  logger.warn("cloud reconcile: auto-restoring interrupted spot host", {
    provider,
    host_id: row.id,
    reason,
    enqueued: !!enqueued,
    rapid_preemption_circuit_breaker:
      preemption?.circuit_breaker_triggered ?? false,
    standard_hold_until: preemption?.state.standard_hold_until,
  });
  await bumpReconcile(provider, DEFAULT_INTERVALS.running_ms);
  return true;
}

async function reconcileProvider(provider: Provider) {
  const prefix = await getProviderPrefix(provider);
  const entry = getServerProvider(provider)?.entry;
  if (!entry) {
    throw new Error(`unsupported cloud provider ${provider}`);
  }
  const hosts = await loadHosts(provider);
  const listed = await listProviderInstances(provider, prefix);
  if (!listed) return;
  const { instances, regions } = listed;

  const remoteById = new Map<string, RemoteInstance>();
  for (const inst of instances) {
    remoteById.set(inst.instance_id, inst);
  }

  const notKnown: HostRow[] = [];
  for (const row of hosts) {
    const instance_id = row.metadata?.runtime?.instance_id;
    if (!instance_id) continue;
    // A relocation owns the host for its maintenance window: its VM and disks
    // come and go on purpose, and this row snapshot would be stale.
    if (hostOfflineFenced(row.maintenance)) continue;
    const remote = remoteById.get(instance_id);
    if (!remote && !vmWouldBeListed(row, regions)) {
      // left as it is, also how often it was missing before
      notKnown.push(row);
      continue;
    }
    try {
      await reconcileHost({ provider, entry, row, remote });
    } catch (err) {
      // must not keep the others from being looked at
      logger.warn("cloud reconcile: a host failed", {
        provider,
        host_id: row.id,
        err,
      });
    }
  }
  if (regions && notKnown.length) {
    logger.warn("cloud reconcile: no answer about some hosts", {
      provider,
      host_ids: notKnown.map(({ id }) => id),
      ...regions,
    });
    tellAdminsOfRegionsWithoutSettings(provider, notKnown, regions);
  }
}

async function reconcileHost({
  provider,
  entry,
  row,
  remote,
}: {
  provider: Provider;
  entry: ProviderEntry;
  row: HostRow;
  // undefined: the provider doesn't have the host's VM
  remote: RemoteInstance | undefined;
}): Promise<void> {
  const runtime = row.metadata?.runtime ?? {};
  const now = new Date();
  const lastActionAt = parseLastActionAt(row);
  const inGrace =
    lastActionAt && now.getTime() - lastActionAt.getTime() < RECONCILE_GRACE_MS;
  const pendingBlockingWork = await hasPendingRestoreBlockingWork(row.id);
  let missingCount = getMissingCount(runtime);
  let nextRuntime = {
    ...runtime,
    provider_status: remote?.status ?? "missing",
    observed_at: now.toISOString(),
    public_ip: remote?.public_ip ?? (remote ? runtime.public_ip : undefined),
    zone: remote?.zone ?? runtime.zone,
  };
  if (!remote) {
    missingCount += 1;
    nextRuntime = setMissingCount(nextRuntime, missingCount, now);
  } else if (missingCount !== 0) {
    nextRuntime = setMissingCount(nextRuntime, 0, now);
  }

  if (inGrace) {
    await updateHost(row, { runtime: nextRuntime });
    return;
  }
  if (pendingBlockingWork) {
    await updateHost(row, { runtime: nextRuntime });
    return;
  }

  if (!remote) {
    if (missingCount < RECONCILE_MISSING_CONFIRMATIONS) {
      await updateHost(row, { runtime: nextRuntime });
      return;
    }
    const { creds } = await getProviderContext(provider, {
      region: hostRegion(row),
    });
    const diskState = await dataDiskStatus(provider, row, creds);
    if (diskState === "unknown") {
      await updateHost(row, { runtime: nextRuntime });
      return;
    }
    // The instance is gone, and its address with it.
    await releaseLostAddressContentDns(row);
    if (diskState === "present") {
      if (
        await enqueueSpotRestore(
          provider,
          row,
          {
            ...nextRuntime,
            public_ip: undefined,
          },
          "missing-instance",
        )
      ) {
        return;
      }
      await updateHost(row, {
        status: "off",
        runtime: {
          ...nextRuntime,
          public_ip: undefined,
        },
      });
      return;
    }
    await updateHost(row, {
      status: "deprovisioned",
      runtime: null,
      public_url: null,
      internal_url: null,
    });
    return;
  }

  const desiredStatus = entry.provider.mapStatus?.(remote.status) ?? row.status;
  const closedRecoveryState = closeStaleObservedSpotRecovery({
    row,
    provider_status: desiredStatus,
    now,
  });
  if (closedRecoveryState) {
    logger.warn("cloud reconcile: closed stale observed spot recovery", {
      provider,
      host_id: row.id,
      previous_phase: row.metadata?.spot_recovery_state?.phase,
      outage_started_at: row.metadata?.spot_recovery_state?.outage_started_at,
    });
  } else {
    await ensureHostReadyVerificationWork({
      provider,
      row,
      provider_status: desiredStatus,
    });
  }
  const bootstrapDone =
    row.metadata?.bootstrap?.status === "done" ||
    row.metadata?.bootstrap_lifecycle?.summary_status === "in_sync";
  const nextStatus =
    desiredStatus === "starting" && bootstrapDone ? "running" : desiredStatus;
  if (nextStatus === "off") {
    // Stopped by the provider (e.g. a spot preemption): no address.
    await releaseLostAddressContentDns(row);
  }
  if (
    nextStatus === "off" &&
    (await enqueueSpotRestore(
      provider,
      row,
      {
        ...nextRuntime,
        public_ip: undefined,
      },
      remote.status ? `provider-status:${remote.status}` : "provider-offline",
    ))
  ) {
    return;
  }
  await updateHost(row, {
    status: nextStatus,
    runtime: nextRuntime,
    ...(closedRecoveryState
      ? { spot_recovery_state: closedRecoveryState }
      : {}),
  });
  // cloud-init handles bootstrap; no queue-based bootstrap scheduling.
}

export type ReconcileRunResult = {
  ran: boolean;
  skipped?: "locked" | "not_due";
  next_at?: Date;
};

export async function runReconcileOnce(
  provider: Provider,
  opts: {
    now?: () => Date;
    intervals?: Intervals;
    reconcile?: (provider: Provider) => Promise<void>;
    count?: (provider: Provider) => Promise<{ total: number; running: number }>;
  } = {},
): Promise<ReconcileRunResult | undefined> {
  const now = opts.now ?? (() => new Date());
  const intervals = opts.intervals ?? DEFAULT_INTERVALS;
  const reconcile = opts.reconcile ?? reconcileProvider;
  const count = opts.count ?? countHosts;

  return await withReconcileLock(provider, async () => {
    const state = await getReconcileState(provider);
    const current = now();
    if (state.next_run_at && state.next_run_at > current) {
      return { ran: false, skipped: "not_due", next_at: state.next_run_at };
    }
    logger.debug("cloud reconcile tick", { provider });
    try {
      await reconcile(provider);
      const counts = await count(provider);
      const next_at = new Date(
        current.getTime() + nextInterval(counts, intervals),
      );
      await setReconcileState(provider, {
        last_run_at: current,
        next_run_at: next_at,
        last_error: null,
      });
      return { ran: true, next_at };
    } catch (err) {
      const next_at = new Date(current.getTime() + intervals.idle_ms);
      await setReconcileState(provider, {
        last_run_at: current,
        next_run_at: next_at,
        last_error: String(err),
      });
      throw err;
    }
  });
}

export function startCloudVmReconciler(
  opts: {
    providers?: Provider[];
    intervals?: Intervals;
  } = {},
) {
  const providers: Provider[] = opts.providers ?? [...PROVIDERS];
  const intervals = opts.intervals ?? DEFAULT_INTERVALS;
  logger.info("startCloudVmReconciler", { providers, intervals });
  const timers = new Map<Provider, NodeJS.Timeout>();
  let stopped = false;

  const schedule = async (provider: Provider, nextAt?: Date) => {
    if (stopped) return;
    let delay = intervals.idle_ms;
    if (nextAt) {
      delay = Math.max(1000, nextAt.getTime() - Date.now());
    } else {
      const counts = await countHosts(provider);
      delay = nextInterval(counts, intervals);
    }
    const timer = setTimeout(() => tick(provider), delay);
    timers.set(provider, timer);
  };

  const tick = async (provider: Provider) => {
    if (stopped) return;
    let nextAt: Date | undefined;
    try {
      const result = await runReconcileOnce(provider, { intervals });
      if (result?.next_at) {
        nextAt = result.next_at;
      } else if (result === undefined) {
        // Lock not acquired; schedule based on state if available.
        const state = await getReconcileState(provider);
        if (state.next_run_at) {
          nextAt = state.next_run_at;
        }
      }
    } catch (err) {
      logger.warn("cloud reconcile failed", { provider, err });
      nextAt = new Date(Date.now() + intervals.idle_ms);
      await setReconcileState(provider, {
        last_error: String(err),
        next_run_at: nextAt,
      });
    }
    await schedule(provider, nextAt);
  };

  for (const provider of providers) {
    void tick(provider);
  }

  return () => {
    stopped = true;
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
  };
}
