/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import type { HostMetricsHistory } from "@cocalc/conat/hub/api/hosts";
import getLogger from "@cocalc/backend/logger";
import getPool, { withSessionAdvisoryLock } from "@cocalc/database/pool";
import adminAlert from "@cocalc/server/messages/admin-alert";
import {
  type AutoGrowResult,
  loadBackgroundAutoGrowHistory,
  maybeAutoGrowHostDiskForBackgroundPressure,
  maybeAutoGrowSharedScratchForBackgroundPressure,
} from "./auto-grow";

const logger = getLogger("server:project-host:auto-grow-maintenance");
const CHECK_INTERVAL_MS = Math.max(
  60_000,
  Number(
    process.env.COCALC_HOST_AUTO_GROW_BACKGROUND_INTERVAL_MS ?? 3 * 60_000,
  ),
);
const HOST_ONLINE_WINDOW_MS = 2 * 60 * 1000;
const STUCK_NOTICE_MINUTES = 24 * 60;
const LOCK_KEY = "project_host_auto_grow_background_maintenance";

let started = false;

type CandidateHostRow = {
  id: string;
};

async function withMaintenanceLock<T>(
  fn: () => Promise<T>,
): Promise<T | undefined> {
  return await withSessionAdvisoryLock({ lockKey: LOCK_KEY, fn });
}

async function listCandidateHostIds(): Promise<string[]> {
  const { rows } = await getPool().query<CandidateHostRow>(
    `
      SELECT id
      FROM project_hosts
      WHERE deleted IS NULL
        AND status = 'running'
        AND last_seen >= NOW() - ($1::text || ' milliseconds')::interval
      ORDER BY updated DESC
    `,
    [HOST_ONLINE_WINDOW_MS],
  );
  return rows.map(({ id }) => id).filter(Boolean);
}

// The disk is short of room (else its growth isn't asked for) and can't grow.
// Told at most once a day for each host, also if the shortage comes and goes in
// between, and whatever the text says; so not a condition alert, which tells
// about each recurrence at once.
async function tellAdminsHostIsStuck(
  host_id: string,
  { reason, stuck }: AutoGrowResult,
  history?: HostMetricsHistory,
): Promise<void> {
  if (!stuck) return;
  // A disk that has just grown to its largest size can look short of room only
  // because it was last measured before that. The next measurement tells.
  const current = history?.points.at(-1);
  const measured = Date.parse(current?.collected_at ?? "");
  if (measured <= Date.parse(stuck.last_grow_at ?? "")) return;
  // This can also be a forecast from the present pace, with room left now.
  const shortage = history?.derived?.disk.reason;
  const used = current?.disk_used_percent;
  await adminAlert({
    subject: `The disk of project host ${host_id} is short of room and can't grow automatically`,
    body: [
      "The disk with the projects of this host is short of room or will be soon, and it can't be grown automatically. Once it is full, projects on the host can fail to start or to save files.",
      "",
      `- host: ${host_id}`,
      `- shortage: ${shortage ?? "not known"}`,
      `- in use: ${used == null ? "not known" : `${Math.round(used)}%`}`,
      `- why it can't grow: ${reason}`,
      `- size of the disk: ${stuck.disk_gb == null ? "not known" : `${stuck.disk_gb} GB`}`,
      `- largest size for automatic growth: ${stuck.max_disk_gb} GB`,
      "",
      "Check the free space of the host now. If the largest size for automatic growth is the reason, see whether it can be raised. Otherwise check the kind of storage, or move projects to another host.",
    ].join("\n"),
    dedupMinutes: STUCK_NOTICE_MINUTES,
    dedupBySubject: true,
  });
}

export async function runBackgroundAutoGrowPass(): Promise<void> {
  const host_ids = await listCandidateHostIds();
  if (!host_ids.length) return;
  const historyByHost = await loadBackgroundAutoGrowHistory(host_ids);
  for (const host_id of host_ids) {
    const diskResult = await maybeAutoGrowHostDiskForBackgroundPressure({
      host_id,
      history: historyByHost.get(host_id),
    });
    if (diskResult.grown) {
      logger.info("background auto-grow completed", {
        host_id,
        next_disk_gb: diskResult.next_disk_gb,
      });
    }
    await tellAdminsHostIsStuck(
      host_id,
      diskResult,
      historyByHost.get(host_id),
    );
    const scratchResult = await maybeAutoGrowSharedScratchForBackgroundPressure(
      {
        host_id,
        history: historyByHost.get(host_id),
      },
    );
    if (scratchResult.grown) {
      logger.info("background shared scratch auto-grow completed", {
        host_id,
        next_shared_scratch_disk_gb: scratchResult.next_disk_gb,
      });
    }
  }
}

export function startBackgroundAutoGrowMaintenance(): void {
  if (started) {
    return;
  }
  started = true;
  logger.info("starting background host auto-grow maintenance loop", {
    CHECK_INTERVAL_MS,
    HOST_ONLINE_WINDOW_MS,
  });
  const run = async () => {
    try {
      await withMaintenanceLock(runBackgroundAutoGrowPass);
    } catch (err) {
      logger.error("background host auto-grow maintenance failed", err);
    }
  };
  void run();
  const timer = setInterval(() => {
    void run();
  }, CHECK_INTERVAL_MS);
  timer.unref?.();
}
