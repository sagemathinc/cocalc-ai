/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Ties a sponsor's runtime slot to one run of the project.  The run is
// projects.state.runtime_generation, which the hub raises by one whenever a
// project-host has started the project.

import getLogger from "@cocalc/backend/logger";
import getPool from "@cocalc/database/pool";
import {
  heartbeatProjectRuntimeSlot,
  releaseEndedProjectRuntimeSlot,
} from "./runtime-slots";
import { loadProjectRuntimeSponsor } from "./runtime-sponsor-db";

const logger = getLogger("projects:runtime-slot-run");

// What a project-host reports when a project's container is gone although
// nobody stopped the project.
const ENDED_BY_ITSELF = "container_missing";

export function parseRuntimeGeneration(value: unknown): number | undefined {
  if (value == null || !/^[0-9]+$/.test(`${value}`)) return undefined;
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : undefined;
}

export function isRunEndedByItself(state: {
  state?: string;
  runtime_exit_reason?: string;
}): boolean {
  return (
    state.state === "opened" && state.runtime_exit_reason === ENDED_BY_ITSELF
  );
}

async function loadRun(project_id: string): Promise<{
  state?: string;
  runtime_exit_reason?: string;
  runtime_generation?: number;
}> {
  const { rows } = await getPool().query(
    `SELECT state->>'state' AS state,
            state->>'runtime_exit_reason' AS runtime_exit_reason,
            state->>'runtime_generation' AS runtime_generation
       FROM projects
      WHERE project_id=$1`,
    [project_id],
  );
  const row = rows?.[0];
  return {
    state: row?.state ?? undefined,
    runtime_exit_reason: row?.runtime_exit_reason ?? undefined,
    runtime_generation: parseRuntimeGeneration(row?.runtime_generation),
  };
}

async function tryToLoadRun(
  project_id: string,
): Promise<Awaited<ReturnType<typeof loadRun>>> {
  try {
    return await loadRun(project_id);
  } catch (err) {
    logger.warn("unable to read which run a runtime slot belongs to", {
      project_id,
      err: `${err}`,
    });
    return {};
  }
}

// The end of every successful start: mark the slot as running, for the run
// that was just started.  The container can end before the slot says so.  The
// report of that writes the project's state first and then looks for the slot;
// here it is the slot first and then the state, so one of the two sees the
// other.
export async function markProjectRuntimeSlotRunning(
  opts: Omit<
    Parameters<typeof heartbeatProjectRuntimeSlot>[0],
    "state" | "runtime_generation"
  >,
): Promise<boolean> {
  const { project_id, sponsor_account_id } = opts;
  const started = await tryToLoadRun(project_id);
  // "starting" is another start, which has no number yet
  const runtime_generation =
    started.state === "starting" ? undefined : started.runtime_generation;
  const marked = await heartbeatProjectRuntimeSlot({
    ...opts,
    state: "running",
    runtime_generation,
  });
  if (runtime_generation == null) return marked;
  const now = await tryToLoadRun(project_id);
  if (
    isRunEndedByItself(now) &&
    now.runtime_generation === runtime_generation
  ) {
    await tryToReleaseEnded({
      project_id,
      sponsor_account_id,
      runtime_generation,
    });
  }
  return marked;
}

// A project-host reported that this run of the project ended by itself.
// Never throws: without it the slot expires as it does when nothing refreshes
// it.
export async function releaseRuntimeSlotOfEndedRun({
  project_id,
  runtime_generation,
}: {
  project_id: string;
  runtime_generation: number;
}): Promise<void> {
  await tryToReleaseEnded({ project_id, runtime_generation });
}

async function tryToReleaseEnded({
  project_id,
  sponsor_account_id,
  runtime_generation,
}: {
  project_id: string;
  sponsor_account_id?: string;
  runtime_generation: number;
}): Promise<void> {
  try {
    await releaseEndedProjectRuntimeSlot({
      sponsor_account_id:
        sponsor_account_id ??
        (await loadProjectRuntimeSponsor(project_id)).sponsor_account_id,
      project_id,
      runtime_generation,
    });
  } catch (err) {
    logger.warn("failed to release the runtime slot of a run that ended", {
      project_id,
      runtime_generation,
      err: `${err}`,
    });
  }
}
