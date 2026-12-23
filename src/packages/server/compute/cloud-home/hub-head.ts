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
// particular a volume with many key files can take minutes to open the first
// time; running out of time then says nothing about the volume or its saves.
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
  type SbCloudKeyProblem,
} from "./sb-cloud";
import { pinnedSbCloudBinary, sbCloudBinaryPath } from "./sb-cloud-binary";
import type { CloudVolumeRole } from "./volume-role";

const logger = getLogger("server:compute:cloud-home:hub-head");

/** Opening tries the volume's key files one by one, over a second each, when
 * its key file isn't known (or was replaced). With it, seconds. */
const HEAD_TIMEOUT_MS = 10 * 60_000;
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
       * - opening: it takes longer than one run may.
       * - busy: the hub had no turn for it in time.
       * - key-problem: the password doesn't open the volume. Alert.
       * - head-problem: HEAD is there but broken (exit 5). Alert: only a
       *   person may repair it (sb-cloud repair-head).
       * - no-result: the output was cut, or isn't sb-cloud's. Alert: the next
       *   run would print the same.
       * - failed: anything else. May last, also because the password is wrong:
       *   an sb-cloud without key_problem doesn't say so.
       */
      reason: HubHeadUnknownReason;
      problem?: SbCloudKeyProblem;
    };

export type HubHeadUnknownReason =
  | "opening"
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
    await pinnedSbCloudBinary();
    return sbCloudBinaryPath();
  },
  mint: mintCloudVolumeCredentials,
  retire: retireCloudVolumeCredentials,
};

/** The volume's HEAD in R2, as the hub reads it. Never throws. */
export async function readCloudVolumeHeadOnHub(
  volume: HubHeadVolume,
  overrides: Partial<HubHeadDeps> = {},
): Promise<HubHead> {
  const deps = { ...defaultDeps, ...overrides };
  try {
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
    if (result.kind === "timeout") {
      return { kind: "unknown", reason: "opening" };
    }
    if (result.kind === "busy") return { kind: "unknown", reason: "busy" };
    if (result.kind === "aborted") return { kind: "unknown", reason: "failed" };
    const head = parseSbCloudHead(result);
    if (head.kind !== "unknown") return head;
    const outcome = classifySbCloudResult({ ...result, stderr: "" });
    if (outcome.kind === "key-problem") {
      const { problem } = outcome;
      return problem === "not-all-tried"
        ? { kind: "unknown", reason: "opening", problem }
        : { kind: "unknown", reason: "key-problem", problem };
    }
    if (outcome.kind === "head-problem") {
      logger.error("cloud /home: a volume's HEAD in R2 is broken", {
        volume_id: volume.id,
      });
      return { kind: "unknown", reason: "head-problem" };
    }
    if (outcome.kind === "no-result") {
      return { kind: "unknown", reason: "no-result" };
    }
    // it may be the credential's fault: the next read mints a new one
    await retireHeadCredential(volume, deps);
    return { kind: "unknown", reason: "failed" };
  } catch (err) {
    logger.warn("cloud /home: the hub could not read a volume's HEAD", {
      volume_id: volume.id,
      err: sanitizeSbCloudText(`${(err as Error)?.message ?? err}`).slice(
        0,
        300,
      ),
    });
    return { kind: "unknown", reason: "failed" };
  }
}

// volume id -> its current credential, and what to log at retiring
const headCredentials = new Map<
  string,
  { creds: MintedCloudHomeCredentials; vm_id: string; parent: string }
>();

/** Tests only. */
export function resetHubHeadCredentials(): void {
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
