/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import getLogger from "@cocalc/backend/logger";
import getPool from "@cocalc/database/pool";
import {
  createInterBayDirectoryClient,
  type BayOwnership,
} from "@cocalc/conat/inter-bay/api";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import { getConfiguredClusterBayIdsForStaticEnumerationOnly } from "@cocalc/server/cluster-config";
import { getInterBayBridge } from "@cocalc/server/inter-bay/bridge";
import { getInterBayFabricClient } from "@cocalc/server/inter-bay/fabric";
import { mapParallelLimit } from "@cocalc/util/async-utils";

const logger = getLogger("server:inter-bay:directory");

/** What to say about a project when a bay that may have it didn't answer. */
export const PROJECT_NOT_CHECKED = "project couldn't be checked; try again";

const LOCAL_EPOCH = 0;
const DIRECTORY_FALLBACK_TIMEOUT_MS = 2_000;
const DIRECTORY_BATCH_FALLBACK_CONCURRENCY = 20;
// For a whole strict batch: browsers give up on a hub call after 15 s, and
// then don't get to read which projects couldn't be checked.
const DIRECTORY_STRICT_BATCH_LIMIT_MS = 10_000;

export async function resolveProjectBay(
  project_id: string,
): Promise<BayOwnership | null> {
  const local = await resolveProjectBayDirect(project_id);
  if (local != null) {
    return local;
  }
  return await createInterBayDirectoryClient({
    client: getInterBayFabricClient(),
  }).resolveProjectBay({ project_id });
}

/**
 * As resolveProjectBay, but null means that every bay answered and none has
 * the project. Throws if it wasn't found and some bay didn't answer: then it
 * may well exist, so don't replace it or treat it as gone.
 */
export async function resolveProjectBayStrict(
  project_id: string,
): Promise<BayOwnership | null> {
  const local = await resolveProjectBayDirect(project_id);
  if (local != null) {
    return local;
  }
  return await createInterBayDirectoryClient({
    client: getInterBayFabricClient(),
  }).resolveProjectBayStrict({ project_id });
}

export async function resolveProjectBayDirect(
  project_id: string,
): Promise<BayOwnership | null> {
  const defaultBayId = getConfiguredBayId();
  const { rows } = await getPool().query<{
    bay_id: string | null;
  }>(
    `
      SELECT COALESCE(owning_bay_id, $2) AS bay_id
      FROM projects
      WHERE project_id = $1
    `,
    [project_id, defaultBayId],
  );
  const bay_id = `${rows[0]?.bay_id ?? ""}`.trim();
  if (!bay_id) {
    return null;
  }
  return { bay_id, epoch: LOCAL_EPOCH };
}

/**
 * The owning bay of each project (null if no bay knows it). With a deadline,
 * directory lookups for projects not found here get only the time left and
 * none start after it; a project not resolved in time is left out of the
 * result, so the caller can tell "unresolved" from "unknown".
 *
 * With strict, a project that wasn't found while some bay didn't answer is
 * left out in the same way; null means that no bay has it. Without a deadline
 * of its own, the lookup as a whole then gets DIRECTORY_STRICT_BATCH_LIMIT_MS.
 *
 * The result has the ids as they were given, whatever their case.
 */
export async function resolveProjectBays(
  project_ids: string[],
  { deadline, strict }: { deadline?: number; strict?: boolean } = {},
): Promise<Map<string, BayOwnership | null>> {
  const uniqueProjectIds = Array.from(new Set(project_ids));
  if (uniqueProjectIds.length === 0) {
    return new Map();
  }
  if (strict) {
    deadline ??= Date.now() + DIRECTORY_STRICT_BATCH_LIMIT_MS;
  }
  const defaultBayId = getConfiguredBayId();
  const { rows } = await getPool().query<{
    project_id: string;
    bay_id: string | null;
  }>(
    `
      SELECT project_id::text,
             COALESCE(owning_bay_id, $2) AS bay_id
      FROM projects
      WHERE project_id = ANY($1::uuid[])
    `,
    [uniqueProjectIds, defaultBayId],
  );
  // The database writes ids in lower case.
  const localBayIds = new Map(
    rows.map((row) => [row.project_id, `${row.bay_id ?? ""}`.trim()]),
  );
  const result = new Map<string, BayOwnership | null>();
  for (const project_id of uniqueProjectIds) {
    const bay_id = localBayIds.get(project_id.toLowerCase());
    if (bay_id) {
      result.set(project_id, { bay_id, epoch: LOCAL_EPOCH });
    }
  }
  const missing = uniqueProjectIds.filter(
    (project_id) => !result.has(project_id),
  );
  // As resolveProjectBay: only ask the directory about projects not found
  // here, so a bay with no fabric credential can still resolve its own.
  if (missing.length === 0) {
    return result;
  }
  if (deadline == null) {
    const directory = createInterBayDirectoryClient({
      client: getInterBayFabricClient(),
    });
    const fallback = await mapParallelLimit(
      missing,
      async (project_id) => await directory.resolveProjectBay({ project_id }),
      DIRECTORY_BATCH_FALLBACK_CONCURRENCY,
    );
    for (let i = 0; i < missing.length; i += 1) {
      result.set(missing[i], fallback[i] ?? null);
    }
    return result;
  }
  // Nothing more once the deadline has passed, not even a fabric client;
  // without one, these projects are unresolved too.
  if (deadline <= Date.now()) {
    return result;
  }
  let client: ReturnType<typeof getInterBayFabricClient>;
  try {
    client = getInterBayFabricClient();
  } catch {
    return result;
  }
  await mapParallelLimit(
    missing,
    async (project_id) => {
      const timeout = deadline - Date.now();
      if (timeout <= 0) return;
      try {
        const directory = createInterBayDirectoryClient({ client, timeout });
        const ownership = strict
          ? await directory.resolveProjectBayStrict({ project_id })
          : await directory.resolveProjectBay({ project_id });
        result.set(project_id, ownership ?? null);
      } catch {
        // Unresolved in time, or (strict) not certain: left out.
      }
    },
    DIRECTORY_BATCH_FALLBACK_CONCURRENCY,
  );
  return result;
}

export async function resolveProjectBayAcrossCluster(
  project_id: string,
): Promise<BayOwnership | null> {
  // Best effort: unreachable bays should not break lookups for projects owned
  // elsewhere in the cluster.
  return (await askEveryBayForProject(project_id)).ownership;
}

/** As resolveProjectBayAcrossCluster, but throws instead of guessing null. */
export async function resolveProjectBayAcrossClusterStrict(
  project_id: string,
): Promise<BayOwnership | null> {
  const { ownership, silentBays } = await askEveryBayForProject(project_id);
  if (ownership == null && silentBays.length > 0) {
    logger.warn("project not found, but some bays did not answer", {
      project_id,
      silentBays,
    });
    throw new Error(PROJECT_NOT_CHECKED);
  }
  return ownership;
}

async function askEveryBayForProject(
  project_id: string,
): Promise<{ ownership: BayOwnership | null; silentBays: string[] }> {
  const silentBays: string[] = [];
  const local = await resolveProjectBayDirect(project_id);
  if (local != null) {
    return { ownership: local, silentBays };
  }
  // This is a miss-path fallback, not the intended steady-state cluster
  // directory design. It keeps attached-bay-owned projects resolvable now,
  // but the long-term fix should be a cluster-wide index or broadcast-style
  // lookup rather than sequential fanout across bays.
  const currentBayId = getConfiguredBayId();
  for (const bay_id of getConfiguredClusterBayIdsForStaticEnumerationOnly()) {
    if (!bay_id || bay_id === currentBayId) {
      continue;
    }
    try {
      const remote = await getInterBayBridge()
        .directory(bay_id, {
          timeout_ms: DIRECTORY_FALLBACK_TIMEOUT_MS,
        })
        .resolveProjectBay({ project_id });
      if (remote != null) {
        return { ownership: remote, silentBays };
      }
    } catch {
      silentBays.push(bay_id);
    }
  }
  return { ownership: null, silentBays };
}

export async function resolveHostBay(
  host_id: string,
  opts: {
    include_deleted?: boolean;
  } = {},
): Promise<BayOwnership | null> {
  const local = await resolveHostBayDirect(host_id, opts);
  if (local != null) {
    return local;
  }
  return await createInterBayDirectoryClient({
    client: getInterBayFabricClient(),
  }).resolveHostBay({
    host_id,
    include_deleted: !!opts.include_deleted,
  });
}

export async function resolveHostBayDirect(
  host_id: string,
  opts: {
    include_deleted?: boolean;
  } = {},
): Promise<BayOwnership | null> {
  const defaultBayId = getConfiguredBayId();
  const deletedFilter = opts.include_deleted ? "" : "AND deleted IS NULL";
  const { rows } = await getPool().query<{
    bay_id: string | null;
  }>(
    `
      SELECT COALESCE(bay_id, $2) AS bay_id
      FROM project_hosts
      WHERE id = $1
        ${deletedFilter}
    `,
    [host_id, defaultBayId],
  );
  const bay_id = `${rows[0]?.bay_id ?? ""}`.trim();
  if (!bay_id) {
    return null;
  }
  return { bay_id, epoch: LOCAL_EPOCH };
}

export async function resolveHostBayAcrossCluster(
  host_id: string,
  opts: {
    include_deleted?: boolean;
  } = {},
): Promise<BayOwnership | null> {
  const local = await resolveHostBayDirect(host_id, opts);
  if (local != null) {
    return local;
  }
  // Same tradeoff as resolveProjectBayAcrossCluster: this is only a bounded
  // fallback path until we have a better cluster-wide ownership directory.
  const currentBayId = getConfiguredBayId();
  for (const bay_id of getConfiguredClusterBayIdsForStaticEnumerationOnly()) {
    if (!bay_id || bay_id === currentBayId) {
      continue;
    }
    try {
      const remote = await getInterBayBridge()
        .directory(bay_id, {
          timeout_ms: DIRECTORY_FALLBACK_TIMEOUT_MS,
        })
        .resolveHostBay({
          host_id,
          include_deleted: !!opts.include_deleted,
        });
      if (remote != null) {
        return remote;
      }
    } catch {
      // Best effort fallback only.
    }
  }
  return null;
}
