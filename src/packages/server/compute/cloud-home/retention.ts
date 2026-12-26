/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Cleaning up saved cloud /homes: once a day the hub lets sb-cloud remove from each volume
// what only its replaced versions need. The last 3 saves stay. That makes a save that breaks
// off harmless, and is no backup: all 3 can be from the last 45 minutes.
//
// It runs while the VM saves. A save that finds its base changed is refused and tried again
// (CHANGED_MEANWHILE in run.ts), and a clean-up that finds a new save stops and is tried
// again later. Data that no version needs is deleted by a later run, after 2 days or more.
//
// The site setting managed_vm_home_cleanup: "no" (the default), "look" (only what would be
// removed is recorded), or "yes".
//
// - One run at a time for a volume, by the bay that owns it: a hub claims it for longer than
//   a run can take, and a run dies with its hub (hub-run.ts). sb-cloud has a lock of its own
//   in the volume; if a run was killed, others are refused for up to 6 hours. Nobody removes
//   that lock.
// - Each run first only looks. Nothing is removed unless the newest version is the save that
//   the hub recorded last.
// - Left alone is a volume whose state isn't clear (ELIGIBLE), and one whose server has a
//   build of sb-cloud that isn't known to allow this (build-policy.ts).
// - What a run that broke off had only marked is removed after 7 days.
// - Never used: --immediate, --no-push-in-flight, --allow-orphaned-history, a shorter grace.

import { randomUUID } from "node:crypto";
import getLogger from "@cocalc/backend/logger";
import getPool from "@cocalc/database/pool";
import { getServerSettings } from "@cocalc/database/settings/server-settings";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import adminAlert from "@cocalc/server/messages/admin-alert";
import {
  cloudHomeCleanup,
  type CloudHomeCleanup,
} from "@cocalc/util/consts/cloud-home-cleanup";
import { recordCloudVolumeEventBestEffort } from "./audit";
import { buildCanCleanUp } from "./build-policy";
import { getCloudHomeConfig, type CloudHomeConfig } from "./config";
import {
  assertCloudVolumeId,
  mintCloudVolumeCredentials,
  retireCloudVolumeCredentials,
} from "./credentials";
import {
  runHubSbCloud,
  spawnHubSbCloud,
  type HubSbCloudResult,
  type HubSbCloudVolume,
} from "./hub-run";
import { parseSbCloudHead, resultJson, sanitizeSbCloudText } from "./sb-cloud";
import { pinnedSbCloudBinary, sbCloudBinaryPath } from "./sb-cloud-binary";
import type { CloudVolumeRole } from "./volume-role";

const logger = getLogger("server:compute:cloud-home:retention");

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** A run may take so long, after it has waited for its turn (HUB_RUN_KINDS.retention). */
const LOOK_MS = 15 * MINUTE;
const APPLY_MS = 60 * MINUTE;
/** Each credential lives longer than its run can: with the wait, and some time to spare. */
const LOOK_CREDENTIAL_SECONDS = 30 * 60;
const APPLY_CREDENTIAL_SECONDS = 90 * 60;
/** Nobody else touches the volume for so long: far longer than both runs can take. */
export const CLAIM_MS = 4 * HOUR;
/** The second run begins only while so much of the claim is left. */
const APPLY_NEEDS_MS = 2 * HOUR;
const NEXT_MS = 24 * HOUR;
const RETRY_MS = 3 * HOUR;
/** Volumes at a time, and in one pass of a hub. */
const PARALLEL = 2;
const PER_PASS = 20;

export const CLEANUP_SUBJECT = "Cloud /homes aren't cleaned up";
/** Admins are told after so long. */
const LATE = "interval '3 days'";
const NAMED = 50;

/** It is known what the volume `v` has, and no server's files may be the only copy. */
const CLEAR = `v.state='ready' AND v.password_encrypted IS NOT NULL
  AND v.head_generation IS NOT NULL AND v.head_snapshot IS NOT NULL
  AND v.emptied_at IS NULL AND v.retention_blocked IS NULL
  AND v.server_hold IS NULL AND v.restore_grant IS NULL
  AND v.no_answer IS NULL AND v.not_exchanged IS NULL`;

/** No server has it. */
const NOBODY = `(vm.id IS NULL OR vm.deleted_at IS NOT NULL
  OR (vm.state='stopped' AND vm.desired_state <> 'running' AND v.restored_instance IS NULL))`;

/** The VM runs, with a server that has restored it, and isn't being stopped. */
const RUNS = `(vm.deleted_at IS NULL AND vm.state='ready' AND vm.desired_state='running'
  AND v.restored_instance=vm.id || ':g' || vm.instance_generation
  AND v.stop_instance IS DISTINCT FROM v.restored_instance)`;

/** That server's sb-cloud allows it: the hub's present build ($1), or another that did. */
const BUILD_ALLOWS = `(v.sb_cloud_build->>'instance'=v.restored_instance
  AND (v.sb_cloud_build->>'sha256'=$1 OR v.sb_cloud_build->'cleans_up'='true'))`;

const FROM = `compute_cloud_volumes v LEFT JOIN compute_vms vm ON vm.id=v.vm_id`;
const ELIGIBLE = `${CLEAR} AND (${NOBODY} OR (${RUNS} AND COALESCE(${BUILD_ALLOWS}, FALSE)))`;

interface Volume extends HubSbCloudVolume {
  vm_id: string | null;
  role: CloudVolumeRole;
  bucket: string;
  /** this run's own id: only it can end the run */
  claim: string;
}

export interface CleanupDeps {
  mode: () => Promise<CloudHomeCleanup>;
  config: () => Promise<CloudHomeConfig | undefined>;
  /** the sha256 of the hub's sb-cloud, only if it is the pinned one */
  pinned: () => Promise<string>;
  canCleanUp: (sha256: string) => Promise<boolean>;
  mint: typeof mintCloudVolumeCredentials;
  retire: typeof retireCloudVolumeCredentials;
  spawnRun: typeof spawnHubSbCloud;
}

const defaultDeps: CleanupDeps = {
  mode: async () => {
    const settings = (await getServerSettings()) as Record<string, unknown>;
    return cloudHomeCleanup(settings.managed_vm_home_cleanup);
  },
  config: getCloudHomeConfig,
  pinned: async () => (await pinnedSbCloudBinary()).sha256,
  canCleanUp: buildCanCleanUp,
  mint: mintCloudVolumeCredentials,
  retire: retireCloudVolumeCredentials,
  spawnRun: spawnHubSbCloud,
};

export const cleanupArgs = (id: string, apply: boolean): string[] => [
  "forget",
  assertCloudVolumeId(id),
  "--policy",
  "home",
  // (the buckets have no lock rules)
  "--no-lock-age",
  "--prune",
  ...(apply ? ["--apply"] : []),
  "--json",
];

export type CleanupOutcome =
  | { kind: "looked" | "cleaned"; numbers: Record<string, number> }
  /** something of it has changed since: nothing was removed, and it is no failure */
  | { kind: "not-now" }
  /** `why`: a fixed word, nothing of sb-cloud's text */
  | { kind: "failed"; why: string };

/** More of the volume's history than usual isn't reached from its newest version. A person
 * has to look at it before anything is removed. */
const ORPHANED = "history-orphaned";

/** Only numbers of its report. */
function numbersOf(json: Record<string, any>): Record<string, number> {
  const all = {
    kept: json.counts?.kept,
    forgotten: json.counts?.forget,
    unused_bytes: json.prune?.unused_bytes,
    deleted_bytes: json.prune_result?.pack_bytes_deleted,
    stored_bytes: json.repository_bytes,
  };
  return Object.fromEntries(
    Object.entries(all).filter(([, n]) => Number.isSafeInteger(n) && n >= 0),
  );
}

function failure(result: HubSbCloudResult): string {
  if (result.kind !== "exited") return result.kind;
  const error = resultJson(result)?.error;
  return typeof error === "string" && /^[a-z-]{1,40}$/.test(error)
    ? error
    : `exit-${result.exit_code}`;
}

async function claimNext(sha256: string): Promise<Volume | undefined> {
  const { rows } = await getPool().query(
    `UPDATE compute_cloud_volumes AS mine
        SET retention_run_id=$3,
            retention_next_at=NOW() + $4 * interval '1 millisecond'
      WHERE id=(SELECT v.id FROM ${FROM}
                 WHERE ${ELIGIBLE} AND v.owning_bay_id=$2
                   AND (v.retention_next_at IS NULL OR v.retention_next_at <= NOW())
                 ORDER BY v.retention_next_at NULLS FIRST, v.id
                 LIMIT 1 FOR UPDATE OF v SKIP LOCKED)
      RETURNING id, COALESCE(vm_id, detached_from_vm_id) AS vm_id, owner_account_id,
                owning_bay_id, role, bucket, key_file, retention_run_id AS claim`,
    [sha256, getConfiguredBayId(), randomUUID(), CLAIM_MS],
  );
  return rows[0];
}

/** Right before something is removed: the volume is still this run's, and what was looked at
 * is its last recorded save. */
async function isAsLookedAt(
  { id, claim }: Volume,
  sha256: string,
  head: { generation: number; snapshot: string },
): Promise<boolean> {
  const { rows } = await getPool().query(
    `SELECT 1 FROM ${FROM}
      WHERE v.id=$2 AND v.retention_run_id=$3 AND ${ELIGIBLE}
        AND v.head_generation=$4 AND v.head_snapshot=$5`,
    [sha256, id, claim, head.generation, head.snapshot],
  );
  return rows.length > 0;
}

async function runOn(
  volume: Volume,
  apply: boolean,
  config: CloudHomeConfig,
  deps: CleanupDeps,
): Promise<HubSbCloudResult> {
  const of = {
    bucket: volume.bucket,
    volume_id: volume.id,
    role: volume.role,
    vm_id: volume.vm_id ?? "",
    // (a deleted volume's objects are removed only once this credential has expired:
    //  see NO_WRITER in deletion.ts)
    reason: "retention",
  } as const;
  const credentials = await deps.mint({
    ...of,
    r2: config.r2,
    permission: apply ? "object-read-write" : "object-read-only",
    ttl_seconds: apply ? APPLY_CREDENTIAL_SECONDS : LOOK_CREDENTIAL_SECONDS,
  });
  try {
    return await runHubSbCloud({
      kind: "retention",
      volume,
      args: cleanupArgs(volume.id, apply),
      binary: sbCloudBinaryPath(),
      account_id: config.r2.account_id,
      credentials,
      timeoutMs: apply ? APPLY_MS : LOOK_MS,
      spawnRun: deps.spawnRun,
    });
  } finally {
    await deps.retire({
      ...of,
      credentials,
      parent_access_key_id: config.r2.parent_access_key_id,
    });
  }
}

async function cleanUp(
  volume: Volume,
  sha256: string,
  config: CloudHomeConfig,
  deps: CleanupDeps,
): Promise<CleanupOutcome> {
  const began = performance.now();
  const looked = await runOn(volume, false, config, deps);
  const head =
    looked.kind === "exited" ? parseSbCloudHead(looked) : { kind: "unknown" };
  if (looked.kind !== "exited" || looked.exit_code !== 0) {
    return { kind: "failed", why: failure(looked) };
  }
  if (head.kind !== "head" || !("snapshot" in head)) {
    return { kind: "failed", why: "no-result" };
  }
  if (!(await isAsLookedAt(volume, sha256, head))) return { kind: "not-now" };
  const numbers = numbersOf(resultJson(looked)!);
  if (performance.now() - began > CLAIM_MS - APPLY_NEEDS_MS) {
    return { kind: "failed", why: "too-slow" };
  }
  const mode = await deps.mode();
  if (mode === "look") return { kind: "looked", numbers };
  if (mode !== "yes" || (await deps.pinned()) !== sha256) {
    return { kind: "not-now" };
  }
  const cleaned = await runOn(volume, true, config, deps);
  if (cleaned.kind !== "exited" || cleaned.exit_code !== 0) {
    const why = failure(cleaned);
    // (a save came first)
    return why === "stale" ? { kind: "not-now" } : { kind: "failed", why };
  }
  const json = resultJson(cleaned);
  return json?.applied === true
    ? { kind: "cleaned", numbers: numbersOf(json) }
    : { kind: "failed", why: "no-result" };
}

/** Does nothing if the volume isn't this run's any more. */
async function endRun(volume: Volume, outcome: CleanupOutcome): Promise<void> {
  const done = outcome.kind === "looked" || outcome.kind === "cleaned";
  const why = outcome.kind === "failed" ? outcome.why : null;
  const blocked = why === ORPHANED;
  const { rows } = await getPool().query(
    `UPDATE compute_cloud_volumes
        SET retention_run_id=NULL,
            retention_next_at=NOW() + $3 * interval '1 millisecond',
            retention_last_at=CASE WHEN $4 THEN NOW() ELSE retention_last_at END,
            retention_error=$5::TEXT,
            retention_blocked=CASE WHEN $6 THEN $5::TEXT ELSE retention_blocked END
      WHERE id=$1 AND retention_run_id=$2 RETURNING id`,
    [volume.id, volume.claim, done ? NEXT_MS : RETRY_MS, done, why, blocked],
  );
  if (!rows.length) return;
  const details = done ? outcome.numbers : { why };
  if (blocked) {
    logger.error("cloud /home: a volume's history isn't as expected", {
      volume_id: volume.id,
    });
  }
  if (outcome.kind === "not-now") return;
  await recordCloudVolumeEventBestEffort({
    volume_id: volume.id,
    action: done ? "cloud_home_retention_run" : "cloud_home_retention_failed",
    status: done ? "success" : "failure",
    actor_kind: "system",
    details: {
      vm_id: volume.vm_id,
      ...(done ? { removed: outcome.kind === "cleaned" } : {}),
      ...details,
    },
  });
}

/** For a maintenance task of every bay: the volumes that are due, the longest overdue first.
 * None is begun after `budget_ms`. */
export async function cleanUpCloudHomes(
  overrides: Partial<CleanupDeps> & { budget_ms?: number } = {},
): Promise<({ id: string } & CleanupOutcome)[]> {
  const { budget_ms = 10 * MINUTE, ...others } = overrides;
  const deps = { ...defaultDeps, ...others };
  if ((await deps.mode()) === "no") return [];
  const config = await deps.config();
  if (!config) return [];
  const stopAt = Date.now() + budget_ms;
  const done: ({ id: string } & CleanupOutcome)[] = [];
  let left = PER_PASS;
  const worker = async () => {
    while (left-- > 0 && Date.now() < stopAt) {
      // (each time: an admin may have changed them)
      if ((await deps.mode()) === "no") return;
      const sha256 = await deps.pinned();
      if (!(await deps.canCleanUp(sha256))) return;
      const volume = await claimNext(sha256);
      if (!volume) return;
      let outcome: CleanupOutcome;
      try {
        outcome = await cleanUp(volume, sha256, config, deps);
      } catch (err) {
        logger.warn("cloud /home: a volume could not be cleaned up", {
          volume_id: volume.id,
          err: sanitizeSbCloudText(`${(err as Error)?.message ?? err}`).slice(
            0,
            300,
          ),
        });
        outcome = { kind: "failed", why: "hub" };
      }
      await endRun(volume, outcome);
      done.push({ id: volume.id, ...outcome });
    }
  };
  const ended = await Promise.allSettled(
    Array.from({ length: PARALLEL }, worker),
  );
  for (const end of ended) if (end.status === "rejected") throw end.reason;
  return done;
}

const WHY = `CASE
  WHEN v.retention_blocked IS NOT NULL THEN 'a person has to look at it: ' || v.retention_blocked
  WHEN v.server_hold IS NOT NULL THEN 'its server is held'
  WHEN NOT (${CLEAR}) THEN 'the state of its last start, stop or save isn''t clear'
  WHEN ${NOBODY} THEN COALESCE('the last run failed: ' || v.retention_error, 'its turn has not come')
  WHEN NOT COALESCE(${RUNS}, FALSE) THEN 'its VM is starting or stopping'
  WHEN NOT COALESCE(${BUILD_ALLOWS}, FALSE)
    THEN 'its server has another build of sb-cloud: it changes at the next start'
  ELSE COALESCE('the last run failed: ' || v.retention_error, 'its turn has not come') END`;

/** At most once a day: which of this bay's volumes weren't cleaned up for 3 days, and why.
 * Returns how many. */
export async function alertCleanup(
  overrides: Partial<CleanupDeps> = {},
): Promise<number> {
  const deps = { ...defaultDeps, ...overrides };
  if ((await deps.mode()) === "no") return 0;
  let sha256 = "";
  let unable = "";
  try {
    sha256 = await deps.pinned();
    if (!(await deps.canCleanUp(sha256))) {
      unable =
        "the pinned build of sb-cloud doesn't say that it keeps exactly the last 3 saves";
    }
  } catch (err) {
    unable = `${(err as Error)?.message ?? err}`;
  }
  const { rows } = await getPool().query<{ id: string; why: string }>(
    `SELECT v.id, ${WHY} AS why FROM ${FROM}
      WHERE v.owning_bay_id=$2 AND v.state NOT IN ('new', 'deleting')
        AND v.head_generation IS NOT NULL
        AND (v.retention_blocked IS NOT NULL
             OR COALESCE(v.retention_last_at, v.first_saved_at) < NOW() - ${LATE})
      ORDER BY v.retention_blocked IS NULL, v.id`,
    [sha256, getConfiguredBayId()],
  );
  if (!rows.length) return 0;
  await adminAlert({
    subject: CLEANUP_SUBJECT,
    body: [
      `On bay ${getConfiguredBayId()}, replaced versions of ${rows.length} cloud /home(s) weren't removed for 3 days. No saved file is concerned: they only take more room, which is charged.`,
      ...(unable ? ["", `This hub can't clean up any: ${unable}.`] : []),
      "",
      ...rows.slice(0, NAMED).map(({ id, why }) => `- ${id}: ${why}`),
      ...(rows.length > NAMED ? [`- and ${rows.length - NAMED} more`] : []),
      "",
      `See docs/managed-vm-cloud-home.md, "Cleaning up".`,
    ].join("\n"),
    // (the list changes all the time)
    dedupMinutes: 24 * 60,
    dedupBySubject: true,
    errorOnFail: true,
  });
  return rows.length;
}
