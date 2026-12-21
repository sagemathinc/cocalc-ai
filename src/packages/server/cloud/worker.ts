// Cloud VM work queue worker. This runs tasks concurrently while keeping a
// steady pipeline of work: claim a batch, execute up to a configurable
// concurrency cap, and as each job completes, claim another. Multiple worker
// processes can run in parallel; Postgres `FOR UPDATE SKIP LOCKED` ensures
// each job is claimed by at most one worker.

import getLogger from "@cocalc/backend/logger";
import {
  claimCloudVmWork,
  deferCloudVmWork,
  markCloudVmWorkDone,
  markCloudVmWorkFailed,
  refreshCloudVmWorkLease,
  requeueStaleCloudVmWork,
  type CloudVmWorkRow,
} from "./db";
import { logCloudVmEvent } from "./db";
import getPool from "@cocalc/database/pool";
import { enqueueCloudVmWorkOnce } from "./db";
import {
  getEffectiveParallelOpsLimit,
  getEffectiveParallelOpsLimits,
} from "@cocalc/server/lro/worker-config";
import { enqueueDueHostDnsReconciliation } from "./host-dns-reconciliation";
import { sweepProjectContentDns } from "./host-content-dns";

const logger = getLogger("server:cloud:worker");
const pool = () => getPool();

const DEFAULT_MAX_CONCURRENCY = 10;
const DEFAULT_PER_PROVIDER = 10;
const DEFAULT_LEASE_REFRESH_MS = 60_000;
const UNKNOWN_HANDLER_RETRY_MS = 30_000;
const UNKNOWN_HANDLER_MAX_ATTEMPTS = 12;

export type CloudVmWorkHandler = (row: CloudVmWorkRow) => Promise<void>;

export type CloudVmWorkHandlers = Record<string, CloudVmWorkHandler>;

export async function processCloudVmWorkOnce(opts: {
  worker_id: string;
  limit?: number;
  handlers: CloudVmWorkHandlers;
  max_concurrency?: number;
  max_per_provider?: number;
  max_per_provider_by_provider?: Map<string, number>;
  stale_in_progress_ms?: number;
  lease_refresh_ms?: number;
}) {
  const maxConcurrency = opts.max_concurrency ?? DEFAULT_MAX_CONCURRENCY;
  const maxPerProvider = opts.max_per_provider ?? DEFAULT_PER_PROVIDER;
  let processed = 0;

  const pending: CloudVmWorkRow[] = [];
  const inFlight = new Set<Promise<void>>();
  const providerCounts = new Map<string, number>();
  const leaseRefreshMs = opts.lease_refresh_ms ?? DEFAULT_LEASE_REFRESH_MS;
  const providerLimitFor = (provider: string) =>
    opts.max_per_provider_by_provider?.get(provider) ?? maxPerProvider;

  const runRow = async (row: CloudVmWorkRow) => {
    const handler = opts.handlers[row.action];
    if (!handler) {
      const error = `no handler for ${row.action}`;
      if (Number(row.attempt ?? 0) >= UNKNOWN_HANDLER_MAX_ATTEMPTS) {
        await markCloudVmWorkFailed(row.id, error);
      } else {
        // During rolling hub upgrades, a previous worker can claim work
        // introduced by the new release. Defer it until upgraded workers are
        // available instead of losing the desired-state transition.
        await deferCloudVmWork({
          id: row.id,
          error,
          not_before: new Date(Date.now() + UNKNOWN_HANDLER_RETRY_MS),
        });
      }
      return;
    }
    const leaseTimer =
      leaseRefreshMs > 0
        ? setInterval(() => {
            void refreshCloudVmWorkLease({
              id: row.id,
              worker_id: opts.worker_id,
            }).catch((err) => {
              logger.warn("cloud work lease refresh failed", {
                id: row.id,
                action: row.action,
                err,
              });
            });
          }, leaseRefreshMs)
        : undefined;
    try {
      await handler(row);
      await markCloudVmWorkDone(row.id);
    } catch (err) {
      logger.warn("cloud work failed", { id: row.id, action: row.action, err });
      await markCloudVmWorkFailed(row.id, `${err}`);
      try {
        await logCloudVmEvent({
          vm_id: row.vm_id,
          action: row.action,
          status: "failure",
          provider: row.payload?.provider as string | undefined,
          error: `${err}`,
        });
      } catch (logErr) {
        logger.warn("cloud work failed: logging failure event failed", {
          id: row.id,
          action: row.action,
          err: logErr,
        });
      }
    } finally {
      if (leaseTimer) clearInterval(leaseTimer);
    }
  };

  const claimMore = async (count: number) => {
    if (count <= 0) return 0;
    const rows = await claimCloudVmWork({
      worker_id: opts.worker_id,
      limit: count,
    });
    if (rows.length) {
      pending.push(...rows);
      processed += rows.length;
    }
    return rows.length;
  };

  const schedule = () => {
    let scheduled = false;
    while (inFlight.size < maxConcurrency && pending.length) {
      const idx = pending.findIndex((row) => {
        const provider = (row.payload?.provider as string) ?? "default";
        return (providerCounts.get(provider) ?? 0) < providerLimitFor(provider);
      });
      if (idx === -1) break;
      const row = pending.splice(idx, 1)[0];
      const provider = (row.payload?.provider as string) ?? "default";
      providerCounts.set(provider, (providerCounts.get(provider) ?? 0) + 1);
      const task = runRow(row).finally(() => {
        providerCounts.set(
          provider,
          Math.max(0, (providerCounts.get(provider) ?? 1) - 1),
        );
        inFlight.delete(task);
      });
      inFlight.add(task);
      scheduled = true;
    }
    return scheduled;
  };

  const requeued = await requeueStaleCloudVmWork({
    older_than_ms: opts.stale_in_progress_ms,
  });
  if (requeued) {
    logger.warn("requeued stale cloud work", { requeued });
  }

  await claimMore(opts.limit ?? maxConcurrency);
  schedule();

  while (inFlight.size || pending.length) {
    if (inFlight.size === 0) {
      const claimed = await claimMore(maxConcurrency);
      schedule();
      if (claimed === 0 && inFlight.size === 0 && pending.length === 0) {
        break;
      }
      continue;
    }
    await Promise.race(inFlight);
    schedule();
    if (inFlight.size < maxConcurrency && pending.length === 0) {
      await claimMore(maxConcurrency - inFlight.size);
      schedule();
    }
  }

  return processed;
}

export async function enqueueMissingRuntimeRefresh(opts: { limit?: number }) {
  const limit = opts.limit ?? 50;
  const { rows } = await pool().query(
    `
      SELECT id, metadata
      FROM project_hosts
      WHERE metadata->'runtime'->>'instance_id' IS NOT NULL
        AND status IN ('starting', 'restarting', 'running')
        AND COALESCE(metadata->'runtime'->>'provider_status', '') <> 'missing'
        AND (
          (
            COALESCE(metadata->'machine'->>'cloud', '') = 'nebius'
            AND COALESCE(metadata->'runtime'->>'public_ip', '') = ''
            AND COALESCE(metadata->'runtime'->>'private_ip', '') = ''
            AND COALESCE(metadata->'runtime'->>'internal_hostname', '') = ''
          )
          OR
          (
            COALESCE(metadata->'machine'->>'cloud', '') <> 'nebius'
            AND COALESCE(metadata->'runtime'->>'public_ip', '') = ''
          )
        )
        -- (Hyperstack project hosts are turned off: their refresh would only be
        --  refused, again every scan)
        AND COALESCE(metadata->'machine'->>'cloud', '') <> 'hyperstack'
        AND deleted IS NULL
      LIMIT $1
    `,
    [limit],
  );
  if (!rows.length) return 0;
  for (const row of rows) {
    const cloud = row.metadata?.machine?.cloud;
    await enqueueCloudVmWorkOnce({
      vm_id: row.id,
      action: "refresh_runtime",
      payload: { provider: cloud, attempt: 0 },
    });
  }
  return rows.length;
}

async function listActiveCloudVmProviders(): Promise<string[]> {
  const { rows } = await pool().query<{ provider: string | null }>(
    `
      SELECT DISTINCT NULLIF(payload->>'provider', '') AS provider
      FROM cloud_vm_work
      WHERE state IN ('queued', 'in_progress')
    `,
  );
  return Array.from(
    new Set(
      rows.map(({ provider }) => `${provider ?? ""}`.trim()).filter(Boolean),
    ),
  );
}

export function startCloudVmWorker(opts: {
  worker_id: string;
  handlers: CloudVmWorkHandlers;
  interval_ms?: number;
  limit?: number;
  max_concurrency?: number;
  max_per_provider?: number;
}) {
  const interval_ms = opts.interval_ms ?? 2000;
  const refreshScanIntervalMs = 30_000;
  const dnsReconciliationScanIntervalMs = 30_000;
  // Backstop for content-origin DNS whose host is gone or moved (see
  // host-content-dns.ts).
  const contentDnsSweepIntervalMs = 15 * 60_000;
  let lastContentDnsSweep = 0;
  let lastRefreshScan = 0;
  let lastDnsReconciliationScan = 0;
  let stopped = false;

  const tick = async () => {
    if (stopped) return;
    try {
      const maxConcurrencyDefault =
        opts.max_concurrency ?? DEFAULT_MAX_CONCURRENCY;
      const maxPerProviderDefault =
        opts.max_per_provider ?? DEFAULT_PER_PROVIDER;
      const [{ value: maxConcurrency }, providers] = await Promise.all([
        getEffectiveParallelOpsLimit({
          worker_kind: "cloud-vm-work",
          default_limit: maxConcurrencyDefault,
        }),
        listActiveCloudVmProviders(),
      ]);
      const providerLimitRows = await getEffectiveParallelOpsLimits({
        worker_kind: "cloud-vm-work",
        default_limit: maxPerProviderDefault,
        scope_type: "provider",
        scope_ids: providers,
      });
      await processCloudVmWorkOnce({
        worker_id: opts.worker_id,
        limit: opts.limit ?? 5,
        handlers: opts.handlers,
        max_concurrency: maxConcurrency,
        max_per_provider: maxPerProviderDefault,
        max_per_provider_by_provider: new Map(
          Array.from(providerLimitRows.entries()).map(([provider, entry]) => [
            provider,
            entry.value,
          ]),
        ),
      });
      if (Date.now() - lastRefreshScan >= refreshScanIntervalMs) {
        lastRefreshScan = Date.now();
        const refreshed = await enqueueMissingRuntimeRefresh({ limit: 50 });
        if (refreshed) {
          logger.debug("refresh_runtime enqueue scan", { refreshed });
        }
      }
      if (
        Date.now() - lastDnsReconciliationScan >=
        dnsReconciliationScanIntervalMs
      ) {
        lastDnsReconciliationScan = Date.now();
        const enqueued = await enqueueDueHostDnsReconciliation({ limit: 100 });
        if (enqueued) {
          logger.info("project-host DNS reconciliation enqueue scan", {
            enqueued,
          });
        }
      }
      if (Date.now() - lastContentDnsSweep >= contentDnsSweepIntervalMs) {
        lastContentDnsSweep = Date.now();
        const swept = await sweepProjectContentDns();
        if (swept.deleted) {
          logger.info("project content DNS sweep", swept);
        }
      }
    } catch (err) {
      logger.warn("cloud worker tick failed", { err });
    }
  };

  // run once immediately, then on interval
  void tick();
  const timer = setInterval(tick, interval_ms);
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
