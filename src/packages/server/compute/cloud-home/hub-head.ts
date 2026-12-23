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
// CPU time, a volume has only one run at a time, and one that used them up isn't
// opened again for a while (longer each time).
//
// The credential is reused (in memory) while it has enough time left, instead
// of one per save; it is retired (logged) when replaced.

import getLogger from "@cocalc/backend/logger";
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
import { pinnedSbCloudBinary, sbCloudBinaryPath } from "./sb-cloud-binary";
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
  /** Couldn't tell. Never an empty or new volume, and not a failed save.
   * Nothing here retries: ask again only as hubHeadRetryMayHelp allows, else
   * alert. */
  | {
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
      paused_until?: Date;
    };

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
 * of the hub: `attempts` made so far without an answer, this one included. */
export function hubHeadRetryMayHelp(
  reason: HubHeadUnknownReason,
  attempts: number,
): boolean {
  switch (reason) {
    case "opening":
      return attempts < NOT_ALL_TRIED_MAX_ATTEMPTS;
    case "paused":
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

const defaultDeps: HubHeadDeps = {
  config: getCloudHomeConfig,
  binary: async () => {
    // (before a credential is made)
    hubSbCloudSandbox();
    await pinnedSbCloudBinary();
    return sbCloudBinaryPath();
  },
  mint: mintCloudVolumeCredentials,
  retire: retireCloudVolumeCredentials,
};

/** volumes being read now */
const reading = new Set<string>();
/** Volumes that used up a run lately. In this process only: a restart of the hub
 * forgets them. */
const paused = new Map<string, { runs: number; until: number }>();

function pause(volume_id: string) {
  const runs = (paused.get(volume_id)?.runs ?? 0) + 1;
  const ms = Math.min(PAUSE_MS * 2 ** (runs - 1), MAX_PAUSE_MS);
  paused.set(volume_id, { runs, until: Date.now() + ms });
}

/** The volume's HEAD in R2, as the hub reads it. Never throws. */
export async function readCloudVolumeHeadOnHub(
  volume: HubHeadVolume,
  overrides: Partial<HubHeadDeps> = {},
): Promise<HubHead> {
  const { id } = volume;
  const until = paused.get(id)?.until ?? 0;
  if (until > Date.now()) {
    return {
      kind: "unknown",
      reason: "paused",
      paused_until: new Date(until),
    };
  }
  if (reading.has(id)) return { kind: "unknown", reason: "busy" };
  reading.add(id);
  try {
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
  if (usedUp) pause(volume.id);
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
    paused.delete(volume.id);
    return head;
  }
  const outcome = classifySbCloudResult({ ...result, stderr: "" });
  if (outcome.kind === "head-problem") return headProblem();
  if (outcome.kind === "key-problem") {
    const { problem } = outcome;
    if (problem !== "not-all-tried") return unknown("key-problem", problem);
    pause(volume.id);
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
  paused.clear();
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
