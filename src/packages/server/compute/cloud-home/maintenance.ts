/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The upkeep of cloud /homes that no VM asks for: checking the buckets, measuring
// what is stored, removing replaced versions, deleting the data of deleted ones, and
// telling admins if any of that doesn't get done.
//
// Every hub's compute worker does all of it, on every bay. Each task runs on its own,
// one run at a time: one that hangs or takes hours never holds up another, and above
// all not the alert about itself. The tasks that work share the work between hubs in
// the database; of each alert only one hub at a time runs a pass, so that admins
// don't get it from each.

import { hostname } from "node:os";
import getLogger from "@cocalc/backend/logger";
import { withSessionAdvisoryLock } from "@cocalc/database/pool";
import { getServerSettings } from "@cocalc/database/settings/server-settings";
import adminAlert from "@cocalc/server/messages/admin-alert";
import { alertCloudHomeBuckets, checkCloudHomeBucketsWhenDue } from "./buckets";
import { chargeCloudHomes } from "./charge";
import {
  alertStuckCloudVolumeDeletions,
  cleanUpDeletedCloudVolumes,
} from "./deletion";
import { alertHeldServers, alertUndecidedStops } from "./held-servers";
import { startHubSbCloudRunner } from "./hub-run";
import { alertCleanup, cleanUpCloudHomes } from "./retention";
import {
  alertUnmeteredCloudVolumes,
  runCloudStorageMeter,
} from "./storage-meter";

const logger = getLogger("server:compute:cloud-home:maintenance");

export interface CloudHomeTask {
  name: string;
  every_ms: number;
  run: () => Promise<unknown>;
}

const MINUTE = 60_000;

const byOneHub = (name: string, fn: () => Promise<unknown>) => async () =>
  await withSessionAdvisoryLock({ lockKey: `cloud-home-${name}`, fn });

/** Whether this hub can run sb-cloud. Tried until it can: the first time also removes
 * what an earlier hub left behind. A site without cloud /home needs no sandbox, so
 * admins are told only if buckets are listed. */
export function hubRunnerTask(): () => Promise<void> {
  let ready = false;
  return async () => {
    if (ready) return;
    try {
      await startHubSbCloudRunner();
      ready = true;
    } catch (err) {
      const settings = (await getServerSettings()) as Record<string, unknown>;
      if (!`${settings.managed_vm_home_buckets ?? ""}`.trim()) return;
      await adminAlert({
        subject: `A hub can't save or restore cloud /homes (${hostname()})`,
        body: `${(err as Error).message}`,
        dedupMinutes: 24 * 60,
        errorOnFail: true,
      });
    }
  };
}

export const cloudHomeTasks = (): CloudHomeTask[] => [
  { name: "runner", every_ms: 10 * MINUTE, run: hubRunnerTask() },
  {
    name: "bucket-check",
    every_ms: 5 * MINUTE,
    run: checkCloudHomeBucketsWhenDue,
  },
  {
    name: "bucket-alert",
    every_ms: 5 * MINUTE,
    run: byOneHub("bucket-alert", alertCloudHomeBuckets),
  },
  { name: "meter", every_ms: 10 * MINUTE, run: runCloudStorageMeter },
  {
    name: "charge",
    every_ms: 5 * MINUTE,
    run: byOneHub("charge", () => chargeCloudHomes()),
  },
  {
    name: "meter-alert",
    every_ms: 30 * MINUTE,
    run: byOneHub("meter-alert", alertUnmeteredCloudVolumes),
  },
  { name: "cleanup", every_ms: 10 * MINUTE, run: () => cleanUpCloudHomes() },
  {
    name: "cleanup-alert",
    every_ms: 30 * MINUTE,
    run: byOneHub("cleanup-alert", () => alertCleanup()),
  },
  { name: "deletion", every_ms: MINUTE, run: cleanUpDeletedCloudVolumes },
  {
    name: "deletion-alert",
    every_ms: 30 * MINUTE,
    run: byOneHub("deletion-alert", alertStuckCloudVolumeDeletions),
  },
  {
    name: "held-servers",
    every_ms: 30 * MINUTE,
    run: byOneHub("held-servers", alertHeldServers),
  },
  {
    name: "undecided-stops",
    every_ms: 30 * MINUTE,
    run: byOneHub("undecided-stops", alertUndecidedStops),
  },
];

/** To be called every few seconds: starts each task that is due and isn't running.
 * It doesn't wait for them and never throws. */
export function cloudHomeMaintenance(tasks = cloudHomeTasks()): () => void {
  const running = new Set<string>();
  const last = new Map<string, number>();
  return () => {
    for (const { name, every_ms, run } of tasks) {
      if (running.has(name)) continue;
      if (Date.now() - (last.get(name) ?? -Infinity) < every_ms) continue;
      last.set(name, Date.now());
      running.add(name);
      void (async () => await run())()
        .catch((err) =>
          logger.warn("upkeep of cloud /homes failed", { task: name, err }),
        )
        .finally(() => running.delete(name));
    }
  };
}
