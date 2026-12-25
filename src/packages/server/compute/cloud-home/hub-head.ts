/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The hub's own reading of a cloud /home volume's HEAD in R2, independent of
// what a VM reports: `sb-cloud status --json`, run on the hub (hub-run.ts)
// with a read-only credential for just this volume. It decides whether there
// is a save to restore, and confirms every save (volumes.ts).
//
// It never guesses: "none" only when sb-cloud says so. Even that doesn't mean
// that nothing was saved: only decideCloudVolumeStart (volume-start.ts) may
// conclude that. Everything else that isn't a HEAD is "unknown", with the reason. In
// particular a volume with many key files takes long to open when its own isn't
// known; running out of time then says nothing about the volume or its saves.
//
// Such a volume must not keep the hub from the others: a run has little time and
// CPU time, a volume has only one run at a time, its owner only some of the places
// (hub-run.ts), and one that used up its run isn't opened again for a while (longer
// each time). That pause is on the volume's row, so it outlasts a restart.
//
// The credential is reused (in memory) while it has enough time left, instead
// of one per save; it is retired (logged) when replaced.

import { hostname } from "node:os";
import getLogger from "@cocalc/backend/logger";
import getPool from "@cocalc/database/pool";
import adminAlert from "@cocalc/server/messages/admin-alert";
import { getCloudHomeConfig, type CloudHomeConfig } from "./config";
import {
  mintCloudVolumeCredentials,
  retireCloudVolumeCredentials,
  type MintedCloudHomeCredentials,
} from "./credentials";
import {
  HUB_RUN_KINDS,
  hubSbCloudSandbox,
  runHubSbCloud,
  type HubSbCloudVolume,
  type spawnHubSbCloud,
} from "./hub-run";
import {
  classifySbCloudResult,
  NOT_ALL_TRIED_MAX_ATTEMPTS,
  parseSbCloudHead,
  RETRY_MAX_ATTEMPTS,
  sanitizeSbCloudText,
  SB_CLOUD_EXIT,
  sbCloudRetryMayHelp,
  type SbCloudKeyProblem,
} from "./sb-cloud";
import {
  pinnedSbCloudBinary,
  SbCloudBinaryPinError,
  sbCloudBinaryPath,
} from "./sb-cloud-binary";
import type { CloudVolumeRole } from "./volume-role";

const logger = getLogger("server:compute:cloud-home:hub-head");

/** Opening tries the volume's key files one by one, over a second each, when
 * its key file isn't known (or was replaced). With it, seconds. (A little more
 * than the run's CPU time, so that a slow network isn't what ends it.) */
const HEAD_TIMEOUT_MS = 3 * 60_000;
/** A volume whose run used up its time isn't opened again before this, doubled
 * each time. */
const PAUSE_MS = 10 * 60_000;
const MAX_PAUSE_MS = 6 * 60 * 60_000;
/** what a run may need of its credential's life */
const HEAD_CREDENTIAL_MIN_MS =
  HUB_RUN_KINDS.head.maxWaitMs + HEAD_TIMEOUT_MS + 60_000;
const HEAD_CREDENTIAL_TTL_SECONDS = 30 * 60;

export type HubHead =
  | { kind: "head"; generation: number; snapshot: string }
  /** no HEAD in R2; possibly no repository there either */
  | { kind: "none" }
  | HubHeadUnknown;

/** Couldn't tell. Never an empty or new volume, and not a failed save. Whatever
 * needed to know (volumes.ts) returns this as it is, and has recorded nothing.
 * Nothing here retries: ask again only as hubHeadRetryMayHelp allows, else
 * alert. */
export interface HubHeadUnknown {
  kind: "unknown";
  /**
   * - opening: it takes more time or CPU time than one run may (or something
   *   else killed the run).
   * - paused: "opening" lately, so nothing was run. Ask again after
   *   `paused_until`.
   * - busy: the hub had no turn for it in time, or is reading it already.
   * - key-problem: the password doesn't open the volume. Alert.
   * - head-problem: HEAD is there but broken (exit 5). Alert: only a
   *   person may repair it (sb-cloud repair-head).
   * - no-result: the output was cut (also of a run that was then killed), or
   *   isn't what sb-cloud prints for this, or it doesn't know our arguments
   *   (exit 2). Alert: the next run would do the same.
   * - failed: anything else. May last, also because the password is wrong:
   *   an sb-cloud without key_problem doesn't say so.
   */
  reason: HubHeadUnknownReason;
  problem?: SbCloudKeyProblem;
  /** (with "paused") */
  paused_until?: Date;
}

export type HubHeadUnknownReason =
  | "opening"
  | "paused"
  | "busy"
  | "key-problem"
  | "head-problem"
  | "no-result"
  | "failed";

/** Whether reading HEAD again may help. False: alert. As with
 * sbCloudRetryMayHelp, the caller must count its attempts, also across restarts
 * of the hub: `attempts` made so far without an answer, this one included.
 * "paused" is no attempt, because nothing was run: don't count it, and wait until
 * `paused_until`. (It ends: each pause follows an "opening", which counts.) */
export function hubHeadRetryMayHelp(
  reason: HubHeadUnknownReason,
  attempts: number,
): boolean {
  switch (reason) {
    case "opening":
      return attempts < NOT_ALL_TRIED_MAX_ATTEMPTS;
    case "paused":
      return true;
    case "busy":
    case "failed":
      return attempts < RETRY_MAX_ATTEMPTS;
    case "key-problem":
    case "head-problem":
    case "no-result":
      return false;
  }
}

export interface HubHeadVolume extends HubSbCloudVolume {
  role: CloudVolumeRole;
  /** the VM it belongs (or belonged) to, for the credential's audit */
  vm_id: string | null;
}

export interface HubHeadDeps {
  config: () => Promise<CloudHomeConfig | undefined>;
  /** the path of the hub's sb-cloud, only if it is the pinned one */
  binary: () => Promise<string>;
  mint: typeof mintCloudVolumeCredentials;
  retire: typeof retireCloudVolumeCredentials;
  spawnRun?: typeof spawnHubSbCloud;
}

/** Until an admin has repaired it, no save is confirmed: so no server is deleted that has
 * changes, and none becomes ready. */
function tellOfPin(err: unknown): never {
  if (err instanceof SbCloudBinaryPinError) {
    void adminAlert({
      subject: `A hub can't check what is saved of cloud /homes (${hostname()})`,
      body: `${err.message}\n\nUntil then no save can be confirmed, so VMs with a cloud /home aren't stopped, and none starts. See "The build of sb-cloud" in docs/managed-vm-cloud-home.md.`,
      dedupMinutes: 24 * 60,
      dedupBySubject: true,
    });
  }
  throw err;
}

const defaultDeps: HubHeadDeps = {
  config: getCloudHomeConfig,
  binary: async () => {
    // (before a credential is made)
    hubSbCloudSandbox();
    await pinnedSbCloudBinary().catch(tellOfPin);
    return sbCloudBinaryPath();
  },
  mint: mintCloudVolumeCredentials,
  retire: retireCloudVolumeCredentials,
};

/** volumes being read now, in this process */
const reading = new Set<string>();

/** Set if the volume used up a run lately. */
async function pausedUntil(volume_id: string): Promise<Date | undefined> {
  const { rows } = await getPool().query(
    `SELECT head_paused_until FROM compute_cloud_volumes
      WHERE id=$1 AND head_paused_until > NOW()`,
    [volume_id],
  );
  return rows[0]?.head_paused_until;
}

/** The volume used up a run, or its HEAD could be read. Never throws: that a pause
 * isn't stored must not change what the run said. (Not fenced by the work lease,
 * like its key file: it says nothing about what is saved.) */
async function setPaused(volume_id: string, usedUp: boolean): Promise<void> {
  try {
    if (usedUp) {
      await getPool().query(
        `UPDATE compute_cloud_volumes
            SET head_pauses = COALESCE(head_pauses, 0) + 1,
                head_paused_until = NOW() + interval '1 millisecond'
                  * LEAST($2 * 2 ^ LEAST(COALESCE(head_pauses, 0), 20), $3)
          WHERE id=$1`,
        [volume_id, PAUSE_MS, MAX_PAUSE_MS],
      );
    } else {
      await getPool().query(
        `UPDATE compute_cloud_volumes
            SET head_pauses = 0, head_paused_until = NULL
          WHERE id=$1 AND head_pauses > 0`,
        [volume_id],
      );
    }
  } catch (err) {
    logger.warn("cloud /home: could not store a volume's pause", {
      volume_id,
      err: `${(err as Error)?.message ?? err}`.slice(0, 300),
    });
  }
}

/** The volume's HEAD in R2, as the hub reads it. Never throws. */
export async function readCloudVolumeHeadOnHub(
  volume: HubHeadVolume,
  overrides: Partial<HubHeadDeps> = {},
): Promise<HubHead> {
  const { id } = volume;
  if (reading.has(id)) return { kind: "unknown", reason: "busy" };
  reading.add(id);
  try {
    const paused_until = await pausedUntil(id);
    if (paused_until) {
      return { kind: "unknown", reason: "paused", paused_until };
    }
    return await readHead(volume, { ...defaultDeps, ...overrides });
  } catch (err) {
    logger.warn("cloud /home: the hub could not read a volume's HEAD", {
      volume_id: id,
      err: sanitizeSbCloudText(`${(err as Error)?.message ?? err}`).slice(
        0,
        300,
      ),
    });
    return { kind: "unknown", reason: "failed" };
  } finally {
    reading.delete(id);
  }
}

async function readHead(
  volume: HubHeadVolume,
  deps: HubHeadDeps,
): Promise<HubHead> {
  const unknown = (
    reason: HubHeadUnknownReason,
    problem?: SbCloudKeyProblem,
  ): HubHead => ({ kind: "unknown", reason, ...(problem && { problem }) });
  const config = await deps.config();
  if (!config) throw new Error("cloud /home isn't configured on this site");
  const binary = await deps.binary();
  const result = await runHubSbCloud({
    kind: "head",
    volume,
    args: ["status", "--json"],
    binary,
    account_id: config.r2.account_id,
    credentials: await headCredential(volume, config, deps),
    timeoutMs: HEAD_TIMEOUT_MS,
    spawnRun: deps.spawnRun,
  });
  if (result.kind === "busy") return unknown("busy");
  const usedUp =
    result.kind === "timeout" ||
    (result.kind === "exited" &&
      (result.exit_code < 0 || result.exit_code > 128));
  if (usedUp) await setPaused(volume.id, true);
  // What a person must look at comes first, so that nothing else makes it look
  // like something that may pass: a broken HEAD, whatever was printed; then output
  // that was cut, however the run ended.
  if (
    result.kind === "exited" &&
    result.exit_code === SB_CLOUD_EXIT.headProblem
  ) {
    return headProblem();
  }
  if (result.stdout_cut) return unknown("no-result");
  if (usedUp) return unknown("opening");
  if (result.kind !== "exited") return unknown("failed"); // (aborted)
  const head = parseSbCloudHead(result);
  if (head.kind !== "unknown") {
    await setPaused(volume.id, false);
    return head;
  }
  const outcome = classifySbCloudResult({ ...result, stderr: "" });
  if (outcome.kind === "head-problem") return headProblem();
  if (outcome.kind === "key-problem") {
    const { problem } = outcome;
    if (problem !== "not-all-tried") return unknown("key-problem", problem);
    await setPaused(volume.id, true);
    return unknown("opening", problem);
  }
  if (!sbCloudRetryMayHelp(outcome, 0)) return unknown("no-result");
  // it may be the credential's fault: the next read mints a new one
  await retireHeadCredential(volume, deps);
  return unknown("failed");

  function headProblem(): HubHead {
    logger.error("cloud /home: a volume's HEAD in R2 is broken", {
      volume_id: volume.id,
    });
    return unknown("head-problem");
  }
}

// volume id -> its current credential, and what to log at retiring
const headCredentials = new Map<
  string,
  { creds: MintedCloudHomeCredentials; vm_id: string; parent: string }
>();

/** Tests only. */
export function resetHubHeads(): void {
  headCredentials.clear();
}

async function headCredential(
  volume: HubHeadVolume,
  config: CloudHomeConfig,
  deps: HubHeadDeps,
): Promise<MintedCloudHomeCredentials> {
  for (const [id, { creds }] of headCredentials) {
    // expired: nothing to retire
    if (creds.expires_at.valueOf() <= Date.now()) headCredentials.delete(id);
  }
  const parent = config.r2.parent_access_key_id;
  const cached = headCredentials.get(volume.id);
  if (
    cached?.parent === parent &&
    cached.creds.expires_at.valueOf() - Date.now() >= HEAD_CREDENTIAL_MIN_MS
  ) {
    return cached.creds;
  }
  await retireHeadCredential(volume, deps);
  const vm_id = volume.vm_id ?? "";
  const creds = await deps.mint({
    r2: config.r2,
    bucket: volume.bucket,
    volume_id: volume.id,
    role: volume.role,
    vm_id,
    reason: "verify",
    ttl_seconds: HEAD_CREDENTIAL_TTL_SECONDS,
  });
  headCredentials.set(volume.id, { creds, vm_id, parent });
  return creds;
}

async function retireHeadCredential(
  volume: HubHeadVolume,
  deps: HubHeadDeps,
): Promise<void> {
  const cached = headCredentials.get(volume.id);
  if (!cached) return;
  headCredentials.delete(volume.id);
  // (never rejects)
  await deps.retire({
    credentials: cached.creds,
    parent_access_key_id: cached.parent,
    bucket: volume.bucket,
    volume_id: volume.id,
    role: volume.role,
    vm_id: cached.vm_id,
    reason: "verify",
  });
}
