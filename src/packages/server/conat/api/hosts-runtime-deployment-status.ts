/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/*
Runtime deployment status loading and observation helpers for hosts.

What belongs here:

- read-only helpers that load runtime deployment configuration for a host
- read-only helpers that merge host metadata with live host-agent /
  managed-component observations into a deployment status snapshot
- small database reads used by automatic runtime deployment reconcile scans

What does not belong here:

- LRO creation
- automatic queueing loops
- reconcile / rollback side effects
- host lifecycle mutation

The goal is to keep the observation pipeline separate from the operational
flows in `hosts.ts`.
*/

import { loadTrustedEffectiveRuntimeDeployments } from "./host-software-admin";
import type {
  HostRuntimeDeploymentStatus,
  HostRuntimeDeploymentRecord,
} from "@cocalc/conat/hub/api/hosts";
import type { HostManagedComponentStatus } from "@cocalc/conat/project-host/api";
import getPool from "@cocalc/database/pool";
import { listProjectHostRuntimeDeployments } from "@cocalc/database/postgres/project-host-runtime-deployments";
import {
  isUnsupportedHostAgentStatusObservationError,
  observedHostAgentFromMetadata,
  observedRuntimeArtifactsFromMetadata,
  summarizeObservedRuntimeDeployments,
  summarizeRollbackTargets,
} from "./hosts-runtime-observation";

type RuntimeStatusHostControlClient = {
  getManagedComponentStatus: () => Promise<HostManagedComponentStatus[]>;
  getInstalledRuntimeArtifacts: (opts?: {
    include_sizes?: boolean;
  }) => Promise<any[]>;
  getHostAgentStatus: () => Promise<any>;
};

function pool() {
  return getPool();
}

// Artifact sizes are measured on the host by walking every installed version,
// which takes many seconds on a host with a long version history and holds up
// the host's other control calls while it runs.  So sizes are opt-in and only
// for admins (see resolveRuntimeStatusIncludeSizes).  Within this hub process,
// per host:
// - concurrent callers share one pending sized read;
// - a new sized read starts at most once per SIZED_INVENTORY_MIN_INTERVAL_MS,
//   whatever the outcome of the previous one;
// - a successful result is reused within that interval;
// - callers stop waiting after SIZED_INVENTORY_MAX_WAIT_MS.  This does NOT
//   cancel the walk on the host, which may keep running, and a later read
//   may queue behind it there.
// The state is per hub process: with several hub processes serving the API,
// up to one sized read may start per process per interval.
export const SIZED_INVENTORY_MIN_INTERVAL_MS = 60_000;
export const SIZED_INVENTORY_MAX_WAIT_MS = 30_000;
const sizedInventoryInFlight = new Map<string, Promise<any[]>>();
const sizedInventoryLastStart = new Map<string, number>();
const sizedInventoryRecent = new Map<string, { at: number; value: any[] }>();

export function sizedInventoryForHost(
  host_id: string,
  read: () => Promise<any[]>,
  now: () => number = Date.now,
): Promise<any[]> {
  const inFlight = sizedInventoryInFlight.get(host_id);
  if (inFlight) {
    return inFlight;
  }
  const recent = sizedInventoryRecent.get(host_id);
  if (recent && now() - recent.at < SIZED_INVENTORY_MIN_INTERVAL_MS) {
    return Promise.resolve(recent.value);
  }
  const lastStart = sizedInventoryLastStart.get(host_id);
  if (
    lastStart != null &&
    now() - lastStart < SIZED_INVENTORY_MIN_INTERVAL_MS
  ) {
    return Promise.reject(
      new Error("sized artifact inventory was read recently; try again later"),
    );
  }
  sizedInventoryLastStart.set(host_id, now());
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error("sized artifact inventory timed out")),
      SIZED_INVENTORY_MAX_WAIT_MS,
    );
    timer.unref?.();
  });
  const result = Promise.race([Promise.resolve().then(read), timeout])
    .then((value) => {
      sizedInventoryRecent.set(host_id, { at: now(), value });
      return value;
    })
    .finally(() => {
      clearTimeout(timer);
      sizedInventoryInFlight.delete(host_id);
    });
  sizedInventoryInFlight.set(host_id, result);
  return result;
}

export function resetSizedInventoryStateForTests(): void {
  sizedInventoryInFlight.clear();
  sizedInventoryLastStart.clear();
  sizedInventoryRecent.clear();
}

// Any account that can list a host may read its deployment status, but only an
// admin may ask for artifact sizes.
export async function resolveRuntimeStatusIncludeSizes({
  include_sizes,
  account_id,
  isAdmin,
}: {
  include_sizes?: boolean;
  account_id?: string;
  isAdmin: (account_id: string) => Promise<boolean>;
}): Promise<boolean> {
  if (include_sizes !== true) {
    return false;
  }
  if (!account_id || !(await isAdmin(account_id))) {
    throw Error("artifact sizes are only available to admins");
  }
  return true;
}

export async function loadHostRowForRuntimeDeploymentsInternal(
  host_id: string,
): Promise<any | undefined> {
  const { rows } = await pool().query(
    `SELECT * FROM project_hosts WHERE id=$1 AND deleted IS NULL LIMIT 1`,
    [host_id],
  );
  return rows[0];
}

export async function listRunningHostIdsForAutomaticRuntimeDeploymentReconcile({
  running_statuses,
}: {
  running_statuses: Set<string>;
}): Promise<string[]> {
  const { rows } = await pool().query<{ id: string }>(
    `SELECT id
     FROM project_hosts
     WHERE deleted IS NULL
       AND LOWER(COALESCE(status, '')) = ANY($1::text[])`,
    [[...running_statuses]],
  );
  return rows
    .map((row) => `${row?.id ?? ""}`.trim())
    .filter((id) => id.length > 0);
}

export async function getHostRuntimeDeploymentStatusInternal({
  id,
  row,
  running_statuses,
  hostControlClient,
  include_sizes = false,
}: {
  id: string;
  row: any;
  running_statuses: Set<string>;
  hostControlClient: (
    id: string,
    timeout_ms: number,
  ) => Promise<RuntimeStatusHostControlClient>;
  // Callers must only set this for admins (resolveRuntimeStatusIncludeSizes).
  include_sizes?: boolean;
}): Promise<HostRuntimeDeploymentStatus> {
  const [configured, effective] = await Promise.all([
    listProjectHostRuntimeDeployments({
      scope_type: "host",
      host_id: row.id,
    }),
    loadTrustedEffectiveRuntimeDeployments({ host_id: row.id }),
  ]);
  let observed_artifacts = observedRuntimeArtifactsFromMetadata(row);
  let observed_components: HostManagedComponentStatus[] | undefined;
  let observed_host_agent = observedHostAgentFromMetadata(row);
  const observation_errors: string[] = [];
  if (running_statuses.has(`${row?.status ?? ""}`.toLowerCase())) {
    try {
      const client = await hostControlClient(id, 15_000);
      const [componentsResult, artifactsResult, hostAgentResult] =
        await Promise.allSettled([
          client.getManagedComponentStatus(),
          include_sizes
            ? sizedInventoryForHost(`${row?.id ?? id}`, () =>
                client.getInstalledRuntimeArtifacts({ include_sizes: true }),
              )
            : client.getInstalledRuntimeArtifacts({ include_sizes: false }),
          client.getHostAgentStatus(),
        ]);
      if (componentsResult.status === "fulfilled") {
        observed_components = componentsResult.value;
      } else {
        observation_errors.push(
          `components: ${componentsResult.reason?.message ?? componentsResult.reason}`,
        );
      }
      if (artifactsResult.status === "fulfilled") {
        observed_artifacts = observedRuntimeArtifactsFromMetadata({
          metadata: {
            software_inventory: artifactsResult.value,
            software: row?.metadata?.software,
          },
        });
      } else if (observed_artifacts.length === 0) {
        observation_errors.push(
          `artifacts: ${artifactsResult.reason?.message ?? artifactsResult.reason}`,
        );
      }
      if (hostAgentResult.status === "fulfilled") {
        observed_host_agent = observedHostAgentFromMetadata({
          metadata: {
            host_agent: hostAgentResult.value,
          },
        });
      } else if (
        !observed_host_agent &&
        !isUnsupportedHostAgentStatusObservationError(hostAgentResult.reason)
      ) {
        observation_errors.push(
          `host_agent: ${hostAgentResult.reason?.message ?? hostAgentResult.reason}`,
        );
      }
    } catch (err) {
      observation_errors.push(`${(err as Error)?.message ?? err}`);
    }
  } else {
    observation_errors.push("host is not currently running");
  }
  return {
    host_id: row.id,
    configured: configured as HostRuntimeDeploymentRecord[],
    effective: effective as HostRuntimeDeploymentRecord[],
    observed_artifacts,
    observed_components,
    observed_host_agent,
    observed_targets: summarizeObservedRuntimeDeployments({
      effective,
      observed_artifacts,
      observed_components,
    }),
    rollback_targets: summarizeRollbackTargets({
      row,
      effective,
      observed_artifacts,
      observed_components,
    }),
    observation_error: observation_errors.join("; ") || undefined,
  };
}
