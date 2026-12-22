/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The hub's scheduled retention of cloud /home volumes
// (docs/managed-vm-cloud-home.md, "Retention policy"): at most once a day per
// ready volume, the hub runs
//
//   sb-cloud forget <volume-id> --policy <role> --prune --apply --json
//
// ON THE HUB (never on a VM: forget and prune delete, and need the hub's
// key), with the hub's own pinned sb-cloud binary, a credential it mints for
// exactly the volume's two prefixes, the volume's password, and the bay's
// retention key (SBCLOUD_HUB_KEY_FILE, which signs the run's tombstones).
//
// - Secrets only in files of a private directory on tmpfs (0700, files
//   0600; hub-run.ts), removed after the run; never in argv. The process
//   gets only the environment it needs, nothing of the hub's, runs with
//   resource limits (and the operator's sandbox, if set), and dies with
//   the hub.
// - The volume is checked before each phase (mint, run): a volume shredded
//   or being deleted meanwhile is not touched again.
// - sb-cloud's output is never stored or logged: only fixed fields of its
//   --json summary are read (repository_bytes, and an error class from the
//   fixed list).
// - Exit 3 with a class saying the volume changed or was busy while the run
//   looked (stale, relist-inconclusive, lease-lost, reclaim-inconclusive),
//   an exit 3 with no class this hub knows, and lease-held / lease-lost at
//   exit 1 (another run holds the volume's prune lease) are retried within
//   the hour. snapshots-unreadable and rescue-unverified (exit 3), any
//   other class at exit 1 or 2 (e.g. a prune that failed after retention
//   changes were applied), a HEAD problem (exit 5), a summary too long to
//   read at exit 3, and any other exit (a run killed, a panic) alert the
//   admins at once; only a run that provably never started alerts on repeat
//   alone. Any failure that repeats (3 runs in a row, 2 for
//   reclaim-inconclusive, or 24 hours of them) alerts too; a successful run
//   resets the count and clears the alert.
//   history-orphaned (HEAD no longer reaches most of the history) stops
//   retention for that volume until an operator clears retention_blocked;
//   --allow-orphaned-history is never passed. It alerts at once, and every
//   sweep repeats the alert of every blocked volume (the daily reminder, and
//   a retry of a failed delivery), without running sb-cloud.
// - Only while no push can be in flight (sagebrush-agent #1183, interim
//   rule): the volume is detached, its VM deleted, or its VM stopped and
//   meant to stay stopped; checked at the claim and again before each phase.
//   The claim also sets a hold, retention_running_until with its claim
//   retention_run_id (10 minutes, renewed every 2 while the run lasts,
//   released after it, each only by its own claim): a VM that starts
//   meanwhile doesn't save the volume until then (run.ts). The hold always
//   outlives the sb-cloud process: a renewal that fails, or finds the hold
//   expired or no longer this run's, kills the run at once (8 minutes
//   before the hold could lapse), and runs are refused unless the process
//   dies with the hub even when the hub is killed outright (pdeathsig or the
//   sandbox's --die-with-parent).
//   (A prune updates HEAD's index list by CAS, so a push waiting to move
//   HEAD then loses its CAS: a safe but failed save. Until sb-cloud retries
//   that CAS, a running VM's volume isn't pruned.)
// - Behind the site setting managed_vm_home_retention_enabled (off by
//   default), and skipped, with a logged notice, while the pinned binary
//   has no `forget` (sagebrush-agent #1131).

import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import getLogger from "@cocalc/backend/logger";
import getPool from "@cocalc/database/pool";
import { getServerSettings } from "@cocalc/database/settings/server-settings";
import {
  conditionAlert,
  conditionCleared,
} from "@cocalc/server/hosts/condition-alert";
import { recordCloudVolumeEventBestEffort } from "./audit";
import { getCloudHomeConfig, type CloudHomeConfig } from "./config";
import {
  assertCloudVolumeId,
  CLOUD_HOME_CREDENTIAL_TTL_SECONDS,
  mintCloudVolumeCredentials,
  retireCloudVolumeCredentials,
  type MintedCloudHomeCredentials,
} from "./credentials";
import { ensureCloudHomeKey } from "./hub-keys";
import {
  hubSbCloudDiesWithHub,
  makeHubRunDir,
  spawnHubSbCloud,
} from "./hub-run";
import { pinnedSbCloudBinary, sbCloudBinaryPath } from "./lifecycle";
import { sanitizeSbCloudText, type CloudVolumeRole } from "./sb-cloud";
import { sbCloudCredsFile } from "./vm-secrets";
import { getCloudVolumePassword } from "./volumes";

const logger = getLogger("server:compute:cloud-home:retention");

/** SQL on the volume `v`: no server can push to it now, so no push is in
 * flight (the interim rule until sagebrush-agent #1183): detached, its VM
 * deleted, or its VM stopped and meant to stay stopped. */
export const NO_PUSH_IN_FLIGHT_SQL = `(v.vm_id IS NULL OR EXISTS (
    SELECT 1 FROM compute_vms vm
     WHERE vm.id=v.vm_id
       AND (vm.deleted_at IS NOT NULL
            OR (vm.state='stopped'
                AND vm.desired_state IN ('stopped', 'deleted')))))`;

/** a successful run: the next one a day later */
export const RETENTION_INTERVAL_MS = 24 * 60 * 60_000;
/** HEAD moved, or another run holds the lease: soon */
export const RETENTION_RETRY_MS = 60 * 60_000;
/** any other failure */
export const RETENTION_ERROR_RETRY_MS = 6 * 60 * 60_000;
/** one run's time limit (a prune of a large volume lists and deletes a lot) */
export const RETENTION_TIMEOUT_MS = 2 * 60 * 60_000;
/** a claimed run that never finished (a crashed hub) is retried after this
 * (each volume is claimed just before its own run) */
const RETENTION_CLAIM_MS = RETENTION_TIMEOUT_MS + 30 * 60_000;
/** How long a run holds the volume against the VM's saves
 * (retention_running_until): short, and renewed while the run lasts, so a
 * hub that dies mid-run blocks a VM's saves for minutes, not the claim's
 * hours. */
export const RETENTION_HOLD_MS = 10 * 60_000;
const RETENTION_HOLD_RENEW_MS = 2 * 60_000;
/** stdout beyond this is not read (the plan lists every snapshot) */
const MAX_STDOUT_BYTES = 16 * 1024 * 1024;

/** The error classes sb-cloud's forget/prune --json may report (README,
 * "Retention"); anything else is "failed", never shown as text. */
export const RETENTION_ERROR_CLASSES = [
  "history-orphaned",
  "lease-held",
  "lease-lost",
  "forgotten-list",
  "server-clock",
  "stale",
  "nothing-pushed",
  "prune-failed",
  "delete-failed",
  "usage",
  "head",
  "failed",
  "relist-inconclusive",
  "reclaim-inconclusive",
  "snapshots-unreadable",
  "rescue-unverified",
] as const;
export type RetentionErrorClass = (typeof RETENTION_ERROR_CLASSES)[number];

function volumeName(id: string): string {
  return assertCloudVolumeId(id);
}

/** argv of a retention run: no secret is ever on it. */
export function sbCloudForgetArgs(volume: {
  id: string;
  role: CloudVolumeRole;
}): string[] {
  if (!["home", "ckpt", "base"].includes(volume.role)) {
    throw new Error("invalid cloud volume role");
  }
  return [
    "forget",
    volumeName(volume.id),
    "--policy",
    volume.role,
    // no R2 lock on cloud /home (see docs: Retention policy); prune keeps
    // its own unreferenced-object grace (48 h), which protects a save
    // uploading while prune runs
    "--no-lock-age",
    "--prune",
    "--apply",
    "--json",
  ];
}

/** The home policy the hub requires of sb-cloud (William, Dec 18 2026: a
 * drive, not a backup): the last 3 complete saves, HEAD included, nothing
 * time-based. Protects only against an interrupted or broken save. */
export const REQUIRED_HOME_POLICY = {
  last: 3,
  hourly: 0,
  daily: 0,
  weekly: 0,
  monthly: 0,
} as const;

/** The least grace for unreferenced objects the hub accepts: it is what
 * protects a save uploading while prune runs (no R2 lock). */
export const MIN_PRUNE_GRACE_HOURS = 48;

/** The flags of a retention run (sbCloudForgetArgs) that sb-cloud must
 * report it accepts. */
const REQUIRED_CLI_FLAGS = ["--no-lock-age"];

/** The exact keys of `sb-cloud forget --show-policy home --json`, v2
 * (sagebrush-agent #1131; v1, at ba7dae8 only, had "no_lock_age" instead of
 * "cli_flags" and is refused): any other set is refused. */
const SHOW_POLICY_V2_KEYS = [
  "v",
  "policy",
  "last",
  "hourly",
  "daily",
  "weekly",
  "monthly",
  "grace_hours",
  "cli_flags",
].sort();

/** Whether sb-cloud's `forget --show-policy home --json` is exactly what a
 * retention run relies on: v2 with exactly its keys (an unknown key, e.g. a
 * new tier, is refused), the home preset of exactly the required policy, a
 * default grace of at least MIN_PRUNE_GRACE_HOURS, and every flag the run
 * passes. */
export function homePolicyMatches(stdout: string): boolean {
  let policy: any;
  try {
    policy = JSON.parse(`${stdout ?? ""}`.trim());
  } catch {
    return false;
  }
  if (!policy || typeof policy !== "object" || Array.isArray(policy)) {
    return false;
  }
  const keys = Object.keys(policy).sort();
  if (
    keys.length !== SHOW_POLICY_V2_KEYS.length ||
    keys.some((k, i) => k !== SHOW_POLICY_V2_KEYS[i])
  ) {
    return false;
  }
  return (
    policy.v === 2 &&
    policy.policy === "home" &&
    Object.entries(REQUIRED_HOME_POLICY).every(([k, v]) => policy[k] === v) &&
    typeof policy.grace_hours === "number" &&
    Number.isFinite(policy.grace_hours) &&
    policy.grace_hours >= MIN_PRUNE_GRACE_HOURS &&
    Array.isArray(policy.cli_flags) &&
    REQUIRED_CLI_FLAGS.every((f) => policy.cli_flags.includes(f))
  );
}

/** The whole environment of a retention run (nothing of the hub's own):
 * secrets only as paths to files in `dir`. */
export function sbCloudRetentionEnv(opts: {
  dir: string;
  bucket: string;
  volume_id: string;
}): Record<string, string> {
  return {
    PATH: "/usr/local/bin:/usr/bin:/bin",
    HOME: join(opts.dir, "home"),
    SBCLOUD_CREDS: join(opts.dir, "creds"),
    SBCLOUD_PASSWORD_FILE: join(opts.dir, "password"),
    SBCLOUD_HUB_KEY_FILE: join(opts.dir, "hub-key"),
    SBCLOUD_BUCKET: opts.bucket,
    SBCLOUD_NAME: volumeName(opts.volume_id),
    SBCLOUD_NO_KEY_CACHE: "1",
    SBCLOUD_HOST: "cocalc-hub",
  };
}

/** Why a run is retried within the hour: sb-cloud's own class (exit 3, or a
 * held or lost lease), or "unclassified" for an exit 3 without a known one. */
export type RetentionRetryReason =
  | "stale"
  | "relist-inconclusive"
  | "lease-lost"
  | "lease-held"
  | "reclaim-inconclusive"
  | "unclassified";

/** exit 3 classes that are retried: the volume changed or was busy while the
 * run looked at it, and the next run normally succeeds */
const RETRY_ON_EXIT_3: readonly RetentionErrorClass[] = [
  "stale",
  "relist-inconclusive",
  "lease-lost",
  "reclaim-inconclusive",
];
/** classes that need a person: a retry gives the same answer (or, for
 * rescue-unverified, the next run succeeds but the data needs a look) */
const ALERT_AT_ONCE: readonly RetentionErrorClass[] = [
  "snapshots-unreadable",
  "rescue-unverified",
  "head",
];

/** How many failed runs in a row, or for how long, before the admins are
 * alerted, whatever the class (a failure that repeats forever is never
 * silent). A successful run resets both. */
export const RETENTION_ALERT_AFTER_FAILURES = 3;
/** reclaim-inconclusive is retried once: its 2nd failed run in a row alerts */
export const RETENTION_RECLAIM_ALERT_AFTER_FAILURES = 2;
export const RETENTION_ALERT_AFTER_MS = 24 * 3600_000;

export type RetentionOutcome =
  | { kind: "ok"; repository_bytes?: number }
  /** retried within the hour */
  | { kind: "retry"; reason: RetentionRetryReason }
  /** stop retrying this volume; an operator looks at it */
  | { kind: "orphaned" }
  | {
      kind: "error";
      /** sb-cloud's, or the hub's own "output-overflow" (the summary went
       *  past its bound) */
      error_class: RetentionErrorClass | "output-overflow";
      exit_code: number;
      /** alert the admins now, not only when it repeats */
      alert?: true;
    };

function parseSummary(stdout: string): any {
  const text = `${stdout ?? ""}`.trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    try {
      return JSON.parse(text.split("\n").pop() || "{}");
    } catch {
      return {};
    }
  }
}

/** What a retention run's exit code and --json summary mean. Only
 * repository_bytes (a non-negative integer) and an error class from the
 * fixed list are read. */
export function classifyRetentionResult(result: {
  exit_code: number;
  stdout: string;
  not_started?: true;
  stdout_overflow?: true;
}): RetentionOutcome {
  // (provably nothing ran: alerts only when it repeats)
  if (result.not_started) {
    return { kind: "error", error_class: "failed", exit_code: -1 };
  }
  const json = parseSummary(result.stdout);
  const error: RetentionErrorClass | undefined =
    typeof json?.error === "string" &&
    (RETENTION_ERROR_CLASSES as readonly string[]).includes(json.error)
      ? json.error
      : undefined;
  const bytes = json?.repository_bytes;
  if (result.exit_code === 0) {
    return Number.isSafeInteger(bytes) && bytes >= 0
      ? { kind: "ok", repository_bytes: bytes }
      : { kind: "ok" };
  }
  if (error === "history-orphaned") return { kind: "orphaned" };
  if (result.exit_code === 5) {
    return { kind: "error", error_class: "head", exit_code: 5, alert: true };
  }
  if (result.exit_code === 3) {
    // (a summary too long to read, e.g. a big plan before the class: it may
    //  hide a class that needs a person, so a person looks)
    if (result.stdout_overflow) {
      return {
        kind: "error",
        error_class: "output-overflow",
        exit_code: 3,
        alert: true,
      };
    }
    if (error && ALERT_AT_ONCE.includes(error)) {
      return { kind: "error", error_class: error, exit_code: 3, alert: true };
    }
    // (a known retry class; an exit 3 with no class, or one this hub doesn't
    //  know, is retried too, and alerts like any failure that repeats)
    return {
      kind: "retry",
      reason:
        error && RETRY_ON_EXIT_3.includes(error)
          ? (error as RetentionRetryReason)
          : "unclassified",
    };
  }
  // (contention, not damage: retried, and alerts only when it repeats)
  if (
    (result.exit_code === 1 || result.exit_code === 2) &&
    (error === "lease-held" || error === "lease-lost")
  ) {
    return { kind: "retry", reason: error };
  }
  return {
    kind: "error",
    error_class: error ?? "failed",
    exit_code: result.exit_code,
    // (exit 1 or 2 with any other class, or any other exit: a run killed
    //  (-1: its hold, its timeout, a signal), a panic (101), …: the run may
    //  have stopped after retention changes were applied, so a person looks
    //  at once. The hub's exit hook kills active runs without recording an
    //  outcome.)
    alert: true,
  };
}

// ---------- running sb-cloud on the hub ----------

export interface RetentionProcessResult {
  /** -1: killed (timeout, abort, a signal) or couldn't start */
  exit_code: number;
  stdout: string;
  /** the process never started: nothing ran */
  not_started?: true;
  /** stdout went past its bound (and is then "") */
  stdout_overflow?: true;
}

export type RetentionRunner = (opts: {
  binary: string;
  args: string[];
  env: Record<string, string>;
  timeoutMs: number;
  /** aborted: the run is killed */
  signal?: AbortSignal;
}) => Promise<RetentionProcessResult>;

/** Spawn sb-cloud on the hub with exactly `env` (hub-run.ts: wrapped with
 * limits and the optional sandbox, killed with the hub). stderr (human
 * text, which may name paths) is read and dropped; stdout is kept up to a
 * bound, for the caller to read fixed fields from, never to store. */
export const spawnRetentionRunner: RetentionRunner = (opts) =>
  spawnHubSbCloud({ ...opts, maxStdoutBytes: MAX_STDOUT_BYTES });

// binary (path and sha256) -> supported, or when "unsupported" was seen
const supportCache = new Map<string, true | number>();
const unsupportedNoticeLogged = new Set<string>();
let dieWithHubNoticeLogged = false;
/** an "unsupported" answer (which may be a transient failure to run the
 * binary) is asked again after this */
export const RETENTION_SUPPORT_RECHECK_MS = 10 * 60_000;

/** Whether this binary has `forget` (sagebrush-agent #1131): `sb-cloud
 * forget --help` exits 0. A yes is cached per binary (path and sha256); a
 * no only for RETENTION_SUPPORT_RECHECK_MS. */
export async function sbCloudSupportsRetention(
  binary: { path: string; sha256: string },
  runner: RetentionRunner = spawnRetentionRunner,
  now = Date.now(),
): Promise<boolean> {
  const key = `${binary.path}:${binary.sha256}`;
  const cached = supportCache.get(key);
  if (cached === true) return true;
  if (cached != null && now - cached < RETENTION_SUPPORT_RECHECK_MS) {
    return false;
  }
  const env = { PATH: "/usr/local/bin:/usr/bin:/bin" };
  const help = await runner({
    binary: binary.path,
    args: ["forget", "--help"],
    env,
    timeoutMs: 30_000,
  });
  // an sb-cloud without the required home policy (e.g. the older tiered
  // one) is refused, never run with its own policy
  const policy =
    help.exit_code === 0
      ? await runner({
          binary: binary.path,
          args: ["forget", "--show-policy", "home", "--json"],
          env,
          timeoutMs: 30_000,
        })
      : undefined;
  const supported =
    !!policy && policy.exit_code === 0 && homePolicyMatches(policy.stdout);
  supportCache.set(key, supported ? true : now);
  return supported;
}

/** Tests only. */
export function resetRetentionSupportCache(): void {
  supportCache.clear();
  unsupportedNoticeLogged.clear();
}

// ---------- the sweep ----------

interface RetentionVolume {
  id: string;
  role: CloudVolumeRole;
  bucket: string;
  owning_bay_id: string;
  vm_id: string | null;
  /** this run's claim of the hold (retention_run_id): only it renews or
   * releases the hold */
  run_id: string;
}

export interface RetentionDeps {
  /** the site setting managed_vm_home_retention_enabled */
  enabled: () => Promise<boolean>;
  config: () => Promise<CloudHomeConfig | undefined>;
  /** the hub's sb-cloud, only if it is the pinned one */
  binary: () => Promise<{ path: string; sha256: string }>;
  runner: RetentionRunner;
  mint: typeof mintCloudVolumeCredentials;
  hubKey: () => Promise<string>;
  limit: number;
  /** a run dies with the hub even when the hub is killed outright (so the
   * hold, which lapses, never outlives a still-running prune) */
  diesWithHub: () => boolean;
  /** how often the hold is renewed while a run lasts */
  holdRenewMs: number;
  /** the hold's length (RETENTION_HOLD_MS) */
  holdMs: number;
  /** renew a run's hold (renewRetentionHold) */
  renewHold: (id: string, run_id: string, holdMs: number) => Promise<boolean>;
}

async function retentionEnabled(): Promise<boolean> {
  const settings = (await getServerSettings()) as Record<string, unknown>;
  const value = settings.managed_vm_home_retention_enabled;
  return value === true || value === "yes" || value === "true";
}

const defaultDeps: RetentionDeps = {
  enabled: retentionEnabled,
  config: getCloudHomeConfig,
  binary: async () => {
    const { sha256 } = await pinnedSbCloudBinary();
    return { path: sbCloudBinaryPath(), sha256 };
  },
  runner: spawnRetentionRunner,
  mint: mintCloudVolumeCredentials,
  hubKey: () => ensureCloudHomeKey("retention"),
  limit: 5,
  diesWithHub: () => hubSbCloudDiesWithHub(),
  holdRenewMs: RETENTION_HOLD_RENEW_MS,
  holdMs: RETENTION_HOLD_MS,
  renewHold: (id, run_id, holdMs) => renewRetentionHold(id, run_id, holdMs),
};

export type RetentionSweepResult =
  | {
      skipped:
        | "disabled"
        | "not-configured"
        | "binary-not-pinned"
        | "unsupported"
        | "no-die-with-hub";
    }
  | { outcomes: Array<{ id: string } & RetentionOutcome> };

/** Run retention on the volumes due for it (ready, with a confirmed save,
 * not blocked), one at a time, each claimed just before its own run (so a
 * claim never waits behind other runs), at most `limit` per sweep. */
export async function runCloudVolumeRetention(
  overrides: Partial<RetentionDeps> = {},
): Promise<RetentionSweepResult> {
  const deps = { ...defaultDeps, ...overrides };
  // (even with retention off: a blocked volume still needs a person)
  await remindBlockedRetention();
  if (!(await deps.enabled())) return { skipped: "disabled" };
  const config = await deps.config();
  if (!config) return { skipped: "not-configured" };
  let binary: { path: string; sha256: string };
  try {
    binary = await deps.binary();
  } catch (err) {
    logger.warn("cloud /home retention skipped: sb-cloud is not pinned", {
      err: `${(err as Error)?.message ?? err}`.slice(0, 500),
    });
    return { skipped: "binary-not-pinned" };
  }
  if (!(await sbCloudSupportsRetention(binary, deps.runner))) {
    const key = `${binary.path}:${binary.sha256}`;
    if (!unsupportedNoticeLogged.has(key)) {
      unsupportedNoticeLogged.add(key);
      logger.warn(
        "cloud /home retention skipped: the pinned sb-cloud has no `forget` with the required home policy (the last 3 complete saves; sagebrush-agent #1131); nothing is pruned",
        { path: binary.path, sha256: binary.sha256 },
      );
    }
    return { skipped: "unsupported" };
  }
  if (!deps.diesWithHub()) {
    if (!dieWithHubNoticeLogged) {
      dieWithHubNoticeLogged = true;
      logger.error(
        "cloud /home retention refused: a run could outlive a hub killed outright (no setpriv --pdeathsig, and COCALC_SB_CLOUD_SANDBOX has no --die-with-parent); nothing is pruned",
      );
    }
    return { skipped: "no-die-with-hub" };
  }
  const hubKey = await deps.hubKey();
  const outcomes: Array<{ id: string } & RetentionOutcome> = [];
  for (let i = 0; i < deps.limit; i++) {
    // (monotonic: a wall-clock step backward can't delay the kill)
    const claimedAt = performance.now();
    const volume = await claimNextRetention(deps.holdMs);
    if (!volume) break;
    // (the hold is renewed while the run lasts, see RETENTION_HOLD_MS; a
    //  renewal that fails or finds no hold kills the run: the VM's saves
    //  may no longer be waiting for it)
    const abort = new AbortController();
    // (a local deadline that doesn't depend on the database: with no
    //  successful renewal for the hold's length minus two renew periods, the
    //  run is killed, even if a renewal hangs and never settles; SA W4 r13
    //  SHOULD-B. The hold was set at the claim, after `claimedAt`.)
    let renewedAt = claimedAt;
    const deadlineMs = deps.holdMs - 2 * deps.holdRenewMs;
    const renew = setInterval(() => {
      if (abort.signal.aborted) return;
      if (performance.now() - renewedAt > deadlineMs) {
        logger.warn("retention hold not renewed in time: the run is killed", {
          volume_id: volume.id,
        });
        abort.abort();
        return;
      }
      const started = performance.now();
      deps
        .renewHold(volume.id, volume.run_id, deps.holdMs)
        .then((held) => {
          if (held) renewedAt = Math.max(renewedAt, started);
          else if (!abort.signal.aborted) abort.abort();
        })
        .catch(() => {
          if (!abort.signal.aborted) abort.abort();
        });
    }, deps.holdRenewMs);
    renew.unref?.();
    try {
      const outcome = await retainOne(volume, {
        deps,
        config,
        binary,
        hubKey,
        signal: abort.signal,
      });
      // (null: shredded, being deleted, or its VM started meanwhile)
      if (outcome == null) continue;
      await recordRetentionOutcome(volume, outcome);
      outcomes.push({ id: volume.id, ...outcome });
    } finally {
      clearInterval(renew);
      // (a renewal still in flight can't revive the hold: the release
      //  clears the run id it matches on)
      // the VM's saves may run again (see pushCloudVolume)
      await releaseRetentionHold(volume.id, volume.run_id);
    }
  }
  return { outcomes };
}

/** Extend this run's hold; false (logged) if it failed, or the hold is
 * no longer this run's or has expired (never extended after it lapsed: a
 * save may have been admitted meanwhile). The caller then kills the run. */
export async function renewRetentionHold(
  id: string,
  run_id: string,
  holdMs: number = RETENTION_HOLD_MS,
): Promise<boolean> {
  try {
    const { rowCount } = await getPool().query(
      `UPDATE compute_cloud_volumes
          SET retention_running_until=NOW() + ($3::int * interval '1 millisecond')
        WHERE id=$1 AND retention_run_id=$2
          AND retention_running_until > clock_timestamp()`,
      [id, run_id, holdMs],
    );
    if (rowCount) return true;
    logger.warn("retention hold lapsed: the run is killed", { volume_id: id });
  } catch (err) {
    logger.warn("retention hold not renewed: the run is killed", {
      volume_id: id,
      err: `${err}`.slice(0, 200),
    });
  }
  return false;
}

/** Release this run's hold (only its own: a stale release never clears a
 * later run's). */
export async function releaseRetentionHold(
  id: string,
  run_id: string,
): Promise<void> {
  await getPool().query(
    `UPDATE compute_cloud_volumes
        SET retention_running_until=NULL, retention_run_id=NULL
      WHERE id=$1 AND retention_run_id=$2`,
    [id, run_id],
  );
}

async function claimNextRetention(
  holdMs: number,
): Promise<RetentionVolume | undefined> {
  const { rows } = await getPool().query<RetentionVolume>(
    `UPDATE compute_cloud_volumes
        SET retention_next_at=NOW() + ($1::int * interval '1 millisecond'),
            retention_running_until=NOW() + ($2::int * interval '1 millisecond'),
            retention_run_id=gen_random_uuid()
      WHERE id IN (
        SELECT v.id FROM compute_cloud_volumes v
         WHERE v.state='ready' AND v.password_encrypted IS NOT NULL
           AND v.head_generation IS NOT NULL AND v.retention_blocked IS NULL
           AND COALESCE(v.retention_next_at, 'epoch') <= NOW()
           AND ${NO_PUSH_IN_FLIGHT_SQL}
         ORDER BY v.retention_next_at NULLS FIRST
         LIMIT 1 FOR UPDATE SKIP LOCKED)
      RETURNING id, role, bucket, owning_bay_id,
                COALESCE(vm_id, detached_from_vm_id) AS vm_id,
                retention_run_id AS run_id`,
    [RETENTION_CLAIM_MS, holdMs],
  );
  return rows[0];
}

/** The volume may still be touched: not shredded, not being deleted, and
 * no push can be in flight (a VM that started since the claim: skipped,
 * retried after it stops). */
async function volumeStillLive(id: string): Promise<boolean> {
  const { rows } = await getPool().query(
    `SELECT 1 FROM compute_cloud_volumes v
      WHERE v.id=$1 AND v.state='ready' AND v.password_encrypted IS NOT NULL
        AND ${NO_PUSH_IN_FLIGHT_SQL}`,
    [id],
  );
  return rows.length > 0;
}

async function writeSecret(path: string, content: string): Promise<void> {
  await writeFile(path, content, { mode: 0o600, flag: "wx" });
}

async function retainOne(
  volume: RetentionVolume,
  {
    deps,
    config,
    binary,
    hubKey,
    signal,
  }: {
    deps: RetentionDeps;
    config: CloudHomeConfig;
    binary: { path: string; sha256: string };
    hubKey: string;
    signal?: AbortSignal;
  },
): Promise<RetentionOutcome | null> {
  let dir: string | undefined;
  let creds: MintedCloudHomeCredentials | undefined;
  const vm_id = volume.vm_id ?? "";
  try {
    // a shred (or deletion) or a VM start since the claim: no credential
    if (!(await volumeStillLive(volume.id))) return null;
    // a new directory, mode 0700, owned by the hub's user, on tmpfs
    dir = await makeHubRunDir("retention");
    const env = sbCloudRetentionEnv({
      dir,
      bucket: volume.bucket,
      volume_id: volume.id,
    });
    await mkdir(env.HOME, { mode: 0o700 });
    creds = await deps.mint({
      r2: config.r2,
      bucket: volume.bucket,
      volume_id: volume.id,
      role: volume.role,
      vm_id,
      reason: "retention",
      permission: "object-read-write",
      ttl_seconds: CLOUD_HOME_CREDENTIAL_TTL_SECONDS,
    });
    await writeSecret(
      env.SBCLOUD_CREDS,
      sbCloudCredsFile({
        account_id: config.r2.account_id,
        credentials: creds,
      }),
    );
    await writeSecret(
      env.SBCLOUD_PASSWORD_FILE,
      await getCloudVolumePassword(volume),
    );
    await writeSecret(env.SBCLOUD_HUB_KEY_FILE, hubKey);
    // and again right before the run
    if (!(await volumeStillLive(volume.id))) return null;
    const result = await deps.runner({
      binary: binary.path,
      args: sbCloudForgetArgs(volume),
      env,
      timeoutMs: RETENTION_TIMEOUT_MS,
      signal,
    });
    return classifyRetentionResult(result);
  } catch (err) {
    // e.g. the password is gone: shredded meanwhile, not a failure
    if (!(await volumeStillLive(volume.id).catch(() => true))) return null;
    // the hub's own failure (mint, password, files): our text, sanitized
    logger.warn("cloud /home retention run could not start", {
      volume_id: volume.id,
      err: sanitizeSbCloudText(`${(err as Error)?.message ?? err}`).slice(
        0,
        300,
      ),
    });
    // (provably before the start: nothing ran, so it alerts only on repeat)
    return { kind: "error", error_class: "failed", exit_code: -1 };
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
    if (creds) {
      await retireCloudVolumeCredentials({
        credentials: creds,
        parent_access_key_id: config.r2.parent_access_key_id,
        bucket: volume.bucket,
        volume_id: volume.id,
        role: volume.role,
        vm_id,
        reason: "retention",
        permission: "object-read-write",
      });
    }
  }
}

function retentionErrorText(outcome: RetentionOutcome): string | null {
  switch (outcome.kind) {
    case "ok":
      return null;
    case "retry":
      switch (outcome.reason) {
        case "stale":
          return "the volume was saved while retention ran (exit 3); retried within the hour";
        case "lease-held":
        case "lease-lost":
          return "another retention run holds the volume's lease; retried within the hour";
        default:
          return `retention couldn't finish (exit 3, ${outcome.reason}); retried within the hour`;
      }
    case "orphaned":
      return "history-orphaned: HEAD no longer reaches most of the volume's history; retention stopped until an operator checks the volume";
    case "error":
      return `sb-cloud forget failed (exit ${outcome.exit_code}, ${outcome.error_class})`;
  }
}

function retentionAlertSubject(volume: RetentionVolume): string {
  return `Cloud /home retention needs attention: volume ${volume.id}`;
}

/** Tell the admins (once, then a daily reminder while it lasts): a class that
 * needs a person, or failed runs that keep repeating. Only ids and fixed
 * classes, never sb-cloud's text. Never throws. */
async function alertRetention(
  volume: RetentionVolume,
  error_class: string,
  when: "at once" | "repeated",
): Promise<void> {
  try {
    await conditionAlert({
      subject: retentionAlertSubject(volume),
      body: [
        `Retention on a cloud /home volume ${when === "at once" ? "needs a person" : "keeps failing"}.`,
        `- volume: ${volume.id} (${volume.role})`,
        `- VM: ${volume.vm_id ?? "none"}`,
        // (a repeat's class may change from run to run: it isn't in the body,
        //  so the alert stays one alert; the volume's retention_error has it)
        when === "repeated"
          ? `- it failed ${RETENTION_ALERT_AFTER_FAILURES} runs in a row (${RETENTION_RECLAIM_ALERT_AFTER_FAILURES} when a reclaim was inconclusive), or for ${RETENTION_ALERT_AFTER_MS / 3600_000} hours; it is still retried`
          : `- class: ${error_class}`,
      ].join("\n"),
      reminderMinutes: 24 * 60,
    });
  } catch (err) {
    logger.error("cloud /home retention alert not sent", {
      volume_id: volume.id,
      err: `${err}`.slice(0, 300),
    });
  }
}

/** Count a failed run (whatever its class) and say whether the failures now
 * repeat: RETENTION_ALERT_AFTER_FAILURES runs in a row (2 when this one is a
 * reclaim-inconclusive: a reclaim is retried once), or failures for
 * RETENTION_ALERT_AFTER_MS (the database's own clock on both ends). */
async function countRetentionFailure(
  volume: RetentionVolume,
  failure_class: string,
): Promise<boolean> {
  const { rows } = await getPool().query<{ repeated: boolean }>(
    `UPDATE compute_cloud_volumes
        SET retention_failures=COALESCE(retention_failures, 0) + 1,
            retention_failing_since=COALESCE(retention_failing_since, NOW())
      WHERE id=$1
      RETURNING retention_failures >= $2
             OR retention_failing_since <= NOW() - $3 * interval '1 millisecond'
             AS repeated`,
    [
      volume.id,
      failure_class === "reclaim-inconclusive"
        ? RETENTION_RECLAIM_ALERT_AFTER_FAILURES
        : RETENTION_ALERT_AFTER_FAILURES,
      RETENTION_ALERT_AFTER_MS,
    ],
  );
  return rows[0]?.repeated === true;
}

/** Remind the admins of every volume whose retention is blocked (e.g.
 * history-orphaned), without running sb-cloud: a blocked volume is never
 * claimed again, so this is what repeats its alert (the daily reminder) and
 * retries one whose delivery failed. Never throws. */
export async function remindBlockedRetention(): Promise<number> {
  try {
    const { rows } = await getPool().query<RetentionVolume>(
      `SELECT id, role, bucket, owning_bay_id,
              -- (as the claim names it, so the alert's body is unchanged)
              COALESCE(vm_id, detached_from_vm_id) AS vm_id, retention_blocked,
              '' AS run_id
         FROM compute_cloud_volumes
        WHERE retention_blocked IS NOT NULL AND state <> 'deleting'
        ORDER BY id`,
    );
    for (const row of rows) {
      await alertRetention(row, `${(row as any).retention_blocked}`, "at once");
    }
    return rows.length;
  } catch (err) {
    logger.error("cloud /home retention: blocked volumes not checked", {
      err: `${err}`.slice(0, 300),
    });
    return 0;
  }
}

async function clearRetentionAlert(volume: RetentionVolume): Promise<void> {
  await conditionCleared(retentionAlertSubject(volume)).catch(() => {});
}

async function recordRetentionOutcome(
  volume: RetentionVolume,
  outcome: RetentionOutcome,
): Promise<void> {
  const error = retentionErrorText(outcome);
  switch (outcome.kind) {
    case "ok":
      await getPool().query(
        `UPDATE compute_cloud_volumes
            SET retention_last_at=NOW(), retention_error=NULL,
                retention_next_at=NOW() + ($2::int * interval '1 millisecond'),
                stored_bytes=COALESCE($3::bigint, stored_bytes),
                -- measured now: the cap's estimate counts saves from here
                pushed_bytes_since_measured=CASE WHEN $3::bigint IS NULL
                     THEN pushed_bytes_since_measured ELSE 0 END,
                stored_bytes_at=CASE WHEN $3::bigint IS NULL
                                     THEN stored_bytes_at ELSE NOW() END,
                -- a successful run ends a run of failures
                retention_failures=0, retention_failing_since=NULL
          WHERE id=$1`,
        [volume.id, RETENTION_INTERVAL_MS, outcome.repository_bytes ?? null],
      );
      await clearRetentionAlert(volume);
      logger.info("cloud /home retention run done", {
        volume_id: volume.id,
        role: volume.role,
        repository_bytes: outcome.repository_bytes,
      });
      break;
    case "orphaned":
      await getPool().query(
        `UPDATE compute_cloud_volumes
            SET retention_blocked='history-orphaned', retention_error=$2,
                retention_next_at=NULL
          WHERE id=$1`,
        [volume.id, error],
      );
      logger.error(
        "cloud /home retention STOPPED for a volume: history-orphaned (an operator must check it; never run with --allow-orphaned-history automatically)",
        { volume_id: volume.id, role: volume.role, vm_id: volume.vm_id },
      );
      await countRetentionFailure(volume, "history-orphaned");
      await alertRetention(volume, "history-orphaned", "at once");
      break;
    default:
      await getPool().query(
        `UPDATE compute_cloud_volumes
            SET retention_error=$2,
                retention_next_at=NOW() + ($3::int * interval '1 millisecond')
          WHERE id=$1`,
        [
          volume.id,
          error,
          outcome.kind === "retry"
            ? RETENTION_RETRY_MS
            : RETENTION_ERROR_RETRY_MS,
        ],
      );
      logger.warn("cloud /home retention run failed", {
        volume_id: volume.id,
        role: volume.role,
        ...(outcome.kind === "retry"
          ? { reason: outcome.reason }
          : { error_class: outcome.error_class, exit_code: outcome.exit_code }),
      });
      {
        // (every failed run counts, whatever its class: one that repeats is
        //  never retried silently forever)
        const why =
          outcome.kind === "retry" ? outcome.reason : outcome.error_class;
        const repeated = await countRetentionFailure(volume, why);
        if (outcome.kind === "error" && outcome.alert) {
          await alertRetention(volume, why, "at once");
        } else if (repeated) {
          await alertRetention(volume, why, "repeated");
        }
      }
  }
  await recordCloudVolumeEventBestEffort({
    volume_id: volume.id,
    action:
      outcome.kind === "ok"
        ? "cloud_home_retention_run"
        : "cloud_home_retention_failed",
    status: outcome.kind === "ok" ? "success" : "failure",
    actor_kind: "system",
    // retries come at most hourly: sampled like periodic saves
    sampled: outcome.kind === "retry",
    details: {
      vm_id: volume.vm_id,
      role: volume.role,
      ...(outcome.kind === "ok"
        ? { repository_bytes: outcome.repository_bytes ?? null }
        : outcome.kind === "retry"
          ? { reason: outcome.reason }
          : outcome.kind === "orphaned"
            ? { reason: "history-orphaned", blocked: true }
            : {
                reason: outcome.error_class,
                exit_code: outcome.exit_code,
              }),
    },
  });
}
