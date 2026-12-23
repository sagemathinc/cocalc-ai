/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// sb-cloud on a managed VM: the commands the worker runs over SSH, and how
// their results are read. A VM with a cloud /home keeps it in R2 (one
// sb-cloud volume) and its own disk is a working copy: restored at start,
// pushed on a timer and before the server is deleted.
//
// Safety rules:
// - never --force (a push from a folder without a completed pull has no base
//   and exits 3 instead of overwriting HEAD), never --delete-gone (it saves
//   a folder that is gone as an empty one), and never `sync` (it may push as
//   well as pull);
// - every push has --fail-on-empty and --fail-on-skip: without them, an empty
//   folder is saved like any other, and files over sb-cloud's size limit are
//   left out of a push that succeeds. An sb-cloud that doesn't know them saves
//   nothing (exit 2);
// - pull and push always use /home/user itself: sb-cloud remembers a folder by
//   its path, so one that is renamed after its pull has no base to push from;
// - a volume that was ever saved, or may have been, is never pushed before its
//   own pull on this server finished. Only the first save has no pull before it
//   (there is nothing to pull): only if the hub's own durable record says that
//   the volume was never saved and no push of it was ever started, after an init
//   that succeeded, and with R2 explicitly reporting no HEAD;
// - every push first checks on the VM that the folder is still the one this
//   server started from (a push can't be built without that check, see
//   sbCloudPushCommand);
// - a commit is confirmed by its HEAD, not only by exit 0, and never by a
//   snapshot being there: a push that failed can leave one behind;
// - no failure is ever read as "this volume is new".
//
// NOT READY FOR CALLERS: the pinned build (SB_CLOUD_SHA256) lacks flags and
// checks that this file expects. Without --fail-on-empty and --fail-on-skip,
// every push is refused (exit 2). It reports neither key_problem nor key_file
// and ignores SBCLOUD_KEY_FILE, so a wrong password is a plain "error". It
// also lacks the check for a HEAD that names an incomplete snapshot (exit 5).
// The pin has to move before anything a site can reach runs sb-cloud; see
// docs/managed-vm-cloud-home.md.

import {
  FOLDER_REFUSED_EXIT,
  ifMarkedFolderCommand,
  markFolderCommand,
  parseFolderRefusal,
  type FolderRefusal,
  type GuardedFolder,
} from "./vm-home-guard";
import {
  parseVmSecretsResult,
  SB_CLOUD_RUN_DIR,
  VM_SECRETS_FAILED_EXIT,
} from "./vm-secrets";
import { requireCloudVolumeRole, type CloudVolumeRole } from "./volume-role";
import {
  requireCloudVolumeInit,
  requireCloudVolumePushStart,
  type CloudVolumeInit,
  type CloudVolumePushStart,
} from "./volume-start";

/** The folder a volume is restored into and pushed from. */
export const CLOUD_HOME_FOLDER = "/home/user";

/** sb-cloud's state (its HOME), outside /home and apart from the secrets
 * (SB_CLOUD_RUN_DIR). */
export const SB_CLOUD_STATE_HOME = "/var/lib/sb-cloud";
export const SB_CLOUD_BIN = "/usr/local/bin/sb-cloud";

export const SB_CLOUD_EXIT = {
  ok: 0,
  error: 1,
  /** arguments it doesn't know: the wrong sb-cloud build, or our mistake */
  usage: 2,
  /** someone else pushed: never overwrite, alert */
  stale: 3,
  /** both changed (sync only) */
  bothChanged: 4,
  /** HEAD problem: sb-cloud repair-head */
  headProblem: 5,
} as const;

function safeName(name: string): string {
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(name)) {
    throw new Error("invalid sb-cloud volume name");
  }
  return name;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function roleDir(role: CloudVolumeRole): string {
  return `${SB_CLOUD_RUN_DIR}/${requireCloudVolumeRole(role)}`;
}

/** sb-cloud records this instead of the machine's hostname (in HEAD and the
 * snapshots): the VM's id, stable across instances and providers, and
 * nothing identifying a user. */
export function sbCloudHostId(vmId: string): string {
  const id = `vm-${vmId}`;
  if (!/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}$/.test(id)) {
    throw new Error("invalid VM id for sb-cloud");
  }
  return id;
}

/** A key file's id, as sb-cloud reports it (`key_file`). */
const KEY_FILE_RE = /^[0-9a-f]{64}$/;

/** The key file for sb-cloud to try first, as environment variables (for
 * every run, on a VM or on the hub). Without it sb-cloud tries the volume's
 * key files one by one, which can take minutes when there are many. Only a
 * hint, so a missing or malformed id is left out (sb-cloud refuses to run
 * with a malformed one). An sb-cloud that doesn't know the variable ignores
 * it. */
export function sbCloudKeyFileEnv(
  keyFile: string | null,
): Record<string, string> {
  return keyFile && KEY_FILE_RE.test(keyFile)
    ? { SBCLOUD_KEY_FILE: keyFile }
    : {};
}

/** One volume, as every sb-cloud command on a VM needs it. */
export interface SbCloudVolume {
  role: CloudVolumeRole;
  bucket: string;
  /** the volume's id */
  name: string;
  /** recorded as the writer instead of the hostname */
  vmId: string;
  /** the volume's key file, null if not known yet. Required, so that no
   * caller forgets it. */
  keyFile: string | null;
}

/** The environment of every sb-cloud run for a volume: credentials and the
 * password only as files (never argv or env values), no cached master key
 * on disk, state outside /home. */
function envFor(v: SbCloudVolume): string {
  const dir = roleDir(v.role);
  return [
    `SBCLOUD_HOST=${sbCloudHostId(v.vmId)}`,
    `HOME=${SB_CLOUD_STATE_HOME}/${v.role}`,
    `SBCLOUD_CREDS=${dir}/creds`,
    `SBCLOUD_PASSWORD_FILE=${dir}/password`,
    `SBCLOUD_BUCKET=${shellQuote(v.bucket)}`,
    `SBCLOUD_NAME=${shellQuote(safeName(v.name))}`,
    "SBCLOUD_NO_KEY_CACHE=1",
    ...Object.entries(sbCloudKeyFileEnv(v.keyFile)).map((e) => e.join("=")),
  ].join(" ");
}

function sbCloud(v: SbCloudVolume, args: string[]): string {
  return `env ${envFor(v)} ${SB_CLOUD_BIN} ${args.join(" ")}`;
}

/** Where a restore of the role is recorded on the VM (vm-home-guard.ts). */
function restoreMark(role: CloudVolumeRole): string {
  return `${SB_CLOUD_STATE_HOME}/restored-${requireCloudVolumeRole(role)}.json`;
}

/** The shell command (run as the VM user) for one sb-cloud operation. A push
 * has a builder of its own: sbCloudPushCommand. */
export function sbCloudCommand(
  opts: SbCloudVolume &
    (
      | {
          /** head: the volume's HEAD in R2 only (`status --json`, no folder) */
          op: "pull" | "status" | "head";
        }
      | {
          op: "init";
          /** the decision to create it (decideCloudVolumeStart) */
          init: CloudVolumeInit;
        }
    ),
): string {
  switch (opts.op) {
    case "init":
      requireCloudVolumeInit(opts.init, opts.name);
      return sbCloud(opts, ["init", "--json"]);
    case "pull":
      // An earlier restore's mark goes first: if this pull is interrupted,
      // the half-restored folder must not pass for a restored one.
      return `rm -f -- ${shellQuote(restoreMark(opts.role))} && ${sbCloud(
        opts,
        ["pull", "--json", "--progress", "--to", shellQuote(CLOUD_HOME_FOLDER)],
      )}`;
    case "status":
      return sbCloud(opts, ["status", "--json", shellQuote(CLOUD_HOME_FOLDER)]);
    case "head":
      return sbCloud(opts, ["status", "--json"]);
  }
}

/** A restored folder: which volume, on which server. */
export interface RestoredVolume {
  role: CloudVolumeRole;
  /** the volume's id */
  name: string;
  vmId: string;
  /** the VM's server: `<vm id>:g<generation>` */
  instance: string;
}

function guardedFolder(v: RestoredVolume): GuardedFolder {
  if (
    !v.instance.startsWith(`${v.vmId}:g`) ||
    !/^\d{1,15}$/.test(v.instance.slice(v.vmId.length + 2))
  ) {
    throw new Error("invalid cloud /home VM instance");
  }
  return {
    folder: CLOUD_HOME_FOLDER,
    mark: restoreMark(v.role),
    volume: safeName(v.name),
    instance: v.instance,
  };
}

/** Records on the VM that /home/user is the folder this server started from;
 * without it no push runs. Run only once the restore is complete and checked, or
 * for the first save of a volume that was never saved
 * (docs/managed-vm-cloud-home.md: "The first save"). */
export function markRestoredCommand(v: RestoredVolume): string {
  return markFolderCommand(guardedFolder(v));
}

/** The shell command that pushes /home. It first checks that the folder is
 * still the one this server restored, and if not exits without running
 * sb-cloud (classifySbCloudResult: "folder-refused"). */
export function sbCloudPushCommand(
  opts: SbCloudVolume &
    RestoredVolume & {
      /** the record that this push starts (startCloudVolumeSave) */
      start: CloudVolumePushStart;
    },
): string {
  const folder = guardedFolder(opts);
  requireCloudVolumePushStart(opts.start, opts.name, opts.instance);
  return ifMarkedFolderCommand(
    folder,
    sbCloud(opts, [
      "push",
      "--json",
      "--progress",
      "--fail-on-empty",
      "--fail-on-skip",
      shellQuote(folder.folder),
    ]),
  );
}

/** Why the password didn't open the volume (sb-cloud's `key_problem`):
 * - wrong-password: it doesn't open the volume's key files;
 * - none-opens: none of the volume's key files can be opened;
 * - not-all-tried: time ran out before every key file was tried. */
const KEY_PROBLEMS = ["wrong-password", "none-opens", "not-all-tried"] as const;

export type SbCloudKeyProblem = (typeof KEY_PROBLEMS)[number];

export type SbCloudOutcome =
  | {
      kind: "ok";
      head?: { generation?: number; snapshot?: string };
      /** a push's new data, from its --json summary (data_added) */
      added?: number;
    }
  | { kind: "stale"; found?: { generation?: number; snapshot?: string } }
  | { kind: "head-problem" }
  /** the volume exists but didn't open: never a new volume */
  | { kind: "key-problem"; problem: SbCloudKeyProblem }
  /** sb-cloud refused to save a folder that is empty, or gone (possibly
   * only since the check before the push). HEAD didn't move. */
  | { kind: "empty-folder" }
  | { kind: "folder-gone" }
  /** sb-cloud did save an empty folder over a saved one: HEAD moved, to a
   * version without files. Not a save: a person must look. */
  | { kind: "emptied"; head?: { generation?: number; snapshot?: string } }
  /** Files were left out (over sb-cloud's size limit). With `head`, the rest
   * was saved and HEAD moved: still not a save of /home. `total` is missing
   * if sb-cloud's number makes no sense. */
  | {
      kind: "files-skipped";
      total?: number;
      head?: { generation?: number; snapshot?: string };
    }
  /** sb-cloud doesn't know the arguments (exit 2): the wrong build, or our
   * mistake. Every run would fail the same way. */
  | { kind: "bad-arguments"; message: string }
  /** The result is missing: stdout was cut (VmShellResult), whatever the exit
   * code, or it isn't sb-cloud's JSON though it exited 0. Never a success, though
   * a push may have saved. Running it again would print as much again: a person
   * must look. */
  | { kind: "no-result" }
  /** the folder isn't the restored one: sb-cloud didn't run */
  | { kind: "folder-refused"; reason: FolderRefusal }
  /** the credentials and password couldn't be put on the VM: sb-cloud didn't
   * run (withVmSecretsCommand). Says nothing about the volume. */
  | { kind: "secrets-not-written"; message: string }
  | { kind: "credentials-expired" }
  /** Anything else, every unexplained exit code included. Says nothing about
   * the volume: not that it is new, nor that the password opens it. May pass:
   * retry only as sbCloudRetryMayHelp allows, then alert. */
  | { kind: "error"; message: string };

/** What a run printed; `stdout_cut` as in VmShellResult. */
export interface SbCloudStdout {
  stdout: string;
  /** required, so that no way of running it leaves this out */
  stdout_cut: boolean;
}

/** sb-cloud's --json result: the last line of its stdout. Undefined if that
 * isn't a JSON object, or stdout was cut. */
function resultJson(r: SbCloudStdout): Record<string, any> | undefined {
  if (r.stdout_cut) return undefined;
  try {
    const json = JSON.parse(r.stdout.trim().split("\n").pop() ?? "");
    return json != null && typeof json === "object" && !Array.isArray(json)
      ? json
      : undefined;
  } catch {
    return undefined;
  }
}

function keyProblem(json: Record<string, any>): SbCloudKeyProblem | undefined {
  return KEY_PROBLEMS.find((p) => p === json.key_problem);
}

/** Each means a failure by being there, whatever its value. */
const FAILURE_MARKERS = [
  "error",
  "key_problem",
  "refused",
  "head_problem",
  "credentials_refused",
  // a listing that was cut short
  "incomplete",
];

/** Files of this kind are listed or counted. sb-cloud leaves both out when there
 * are none; anything but an empty list and the number 0 isn't none. */
function hasFiles(
  json: Record<string, any>,
  kind: "skipped" | "unreadable" | "stale",
): boolean {
  const list = json[kind];
  const total = json[`${kind}_total`];
  return (
    (list !== undefined && !(Array.isArray(list) && !list.length)) ||
    (total !== undefined && total !== 0)
  );
}

/** What in the result itself contradicts a success, whatever the exit code and
 * whatever HEAD it names; undefined if nothing does. */
function contradiction(
  json: Record<string, any>,
): "skipped" | "failed" | "emptied" | undefined {
  if (hasFiles(json, "skipped")) return "skipped";
  if (
    FAILURE_MARKERS.some((name) => json[name] !== undefined) ||
    hasFiles(json, "unreadable")
  ) {
    return "failed";
  }
  if (json.emptied !== undefined && json.emptied !== false) return "emptied";
}

/** The key file a command says it opened the volume with, to store and pass
 * to the next one. Undefined if it reports none (an older sb-cloud, or a
 * command that doesn't say), or if the volume didn't open. */
export function sbCloudKeyFile(result: SbCloudStdout): string | undefined {
  const json = resultJson(result);
  if (!json || json.key_problem !== undefined) return undefined;
  const id = json.key_file;
  return typeof id === "string" && KEY_FILE_RE.test(id) ? id : undefined;
}

/** What an sb-cloud run's exit code and --json stdout mean for the worker. */
export function classifySbCloudResult(
  result: SbCloudStdout & { exit_code: number; stderr: string },
): SbCloudOutcome {
  if (result.exit_code === FOLDER_REFUSED_EXIT) {
    return {
      kind: "folder-refused",
      reason: parseFolderRefusal(result.stdout),
    };
  }
  if (result.exit_code === VM_SECRETS_FAILED_EXIT && !result.stdout_cut) {
    const { error } = parseVmSecretsResult(result.stdout);
    return {
      kind: "secrets-not-written",
      message: sanitizeSbCloudText(`${error ?? "unknown error"}`).slice(-1000),
    };
  }
  // (these exit codes say enough by themselves, and are never retried either)
  if (
    result.stdout_cut &&
    result.exit_code !== SB_CLOUD_EXIT.usage &&
    result.exit_code !== SB_CLOUD_EXIT.stale &&
    result.exit_code !== SB_CLOUD_EXIT.headProblem
  ) {
    return { kind: "no-result" };
  }
  const parsed = resultJson(result);
  const json = parsed ?? {};
  // only a well-formed HEAD is believed: a 64-hex snapshot id and a
  // non-negative integer generation (anything else is treated as none)
  const head =
    json.head &&
    typeof json.head.snapshot === "string" &&
    /^[0-9a-f]{64}$/.test(json.head.snapshot) &&
    Number.isSafeInteger(json.head.generation) &&
    json.head.generation >= 0
      ? { generation: json.head.generation, snapshot: json.head.snapshot }
      : undefined;
  // a push's summary: only the one number, and only if well-formed
  const dataAdded = json.summary?.data_added;
  const added =
    Number.isSafeInteger(dataAdded) && dataAdded >= 0 ? dataAdded : undefined;
  // whatever the exit code: a refusal is never a save
  if (json.refused === "empty-folder" || json.refused === "folder-gone") {
    return { kind: json.refused };
  }
  const problem = keyProblem(json);
  if (problem) return { kind: "key-problem", problem };
  switch (result.exit_code) {
    case SB_CLOUD_EXIT.stale:
      return { kind: "stale", found: head };
    case SB_CLOUD_EXIT.headProblem:
      return { kind: "head-problem" };
  }
  if (json.head_problem !== undefined) return { kind: "head-problem" };
  const wrong = contradiction(json);
  if (wrong === "skipped") {
    const total = json.skipped_total;
    return {
      kind: "files-skipped",
      ...(Number.isSafeInteger(total) && total > 0 ? { total } : {}),
      ...(result.exit_code === SB_CLOUD_EXIT.ok ? { head } : {}),
    };
  }
  if (result.exit_code === SB_CLOUD_EXIT.ok && wrong !== "failed") {
    if (!parsed) return { kind: "no-result" };
    if (wrong === "emptied") return { kind: "emptied", head };
    return added == null ? { kind: "ok", head } : { kind: "ok", head, added };
  }
  // Only stderr, sanitized as a whole BEFORE anything else looks at it;
  // then only its last few non-JSON lines are kept. stdout (--json) and the
  // --progress JSON lines are never kept. This text is stored and shown.
  const message =
    sanitizeSbCloudText(boundedTail(result.stderr ?? "", 20_000))
      .split("\n")
      .filter((line) => line.trim() && !line.trim().startsWith("{"))
      .slice(-5)
      .join("\n")
      .slice(-1000) || `sb-cloud failed (exit ${result.exit_code})`;
  if (result.exit_code === SB_CLOUD_EXIT.usage) {
    return { kind: "bad-arguments", message };
  }
  if (/expired/i.test(message) && /credential|token/i.test(message)) {
    return { kind: "credentials-expired" };
  }
  return { kind: "error", message };
}

export type SbCloudRestore =
  /** the folder holds exactly the expected version */
  | { kind: "restored"; head: { generation: number; snapshot: string } }
  /** the pull failed */
  | { kind: "failed"; outcome: SbCloudOutcome }
  /** it restored something else, or HEAD moved, or it doesn't say */
  | { kind: "other-version" }
  /** some files are from an older version, because the save left them out */
  | { kind: "stale-files" };

/** Whether a pull restored `expected`, the HEAD that the hub read in R2 before.
 * The one check before a folder is marked as restored (markRestoredCommand) and
 * the restore is recorded (recordCloudVolumeRestore), with `head`. */
export function confirmSbCloudRestore(
  result: Parameters<typeof classifySbCloudResult>[0],
  expected: { generation: number; snapshot: string },
): SbCloudRestore {
  const outcome = classifySbCloudResult(result);
  if (outcome.kind !== "ok") return { kind: "failed", outcome };
  const json = resultJson(result) ?? {};
  // `head` is HEAD at the pull, `restored` the version it put in the folder
  if (
    outcome.head?.generation !== expected.generation ||
    outcome.head.snapshot !== expected.snapshot ||
    json.restored !== expected.snapshot
  ) {
    return { kind: "other-version" };
  }
  if (hasFiles(json, "stale") || json.stale_incomplete !== undefined) {
    return { kind: "stale-files" };
  }
  const { generation, snapshot } = expected;
  return { kind: "restored", head: { generation, snapshot } };
}

/** Attempts in all, the first included, to open a volume whose key files
 * couldn't all be tried in time. */
export const NOT_ALL_TRIED_MAX_ATTEMPTS = 3;

/** The same for any other failure. One that lasts may be anything, also a
 * password that opens nothing: sb-cloud may not say so (key_problem). */
export const RETRY_MAX_ATTEMPTS = 5;

/** Whether running the same command again may help. False: a person must
 * look, so alert. The caller must count its attempts, also across restarts of
 * the hub, and pass the count: `attempts` made so far, the failed one
 * included. That caps every retry, and at the cap the caller must alert. */
export function sbCloudRetryMayHelp(
  outcome: SbCloudOutcome,
  attempts: number,
): boolean {
  switch (outcome.kind) {
    case "credentials-expired":
    case "secrets-not-written":
    case "error":
      return attempts < RETRY_MAX_ATTEMPTS;
    case "key-problem":
      return (
        outcome.problem === "not-all-tried" &&
        attempts < NOT_ALL_TRIED_MAX_ATTEMPTS
      );
    default:
      return false;
  }
}

/** The HEAD in R2 from `sb-cloud status --json` (op "head"): "none" only
 * when it says so explicitly (`"head": null`); anything not well-formed is
 * "unknown", never taken as an empty volume. The command may not open the
 * repository, so no answer of it means that the password is right. "none" means
 * only that R2 has no HEAD, whether there is a repository or not: never create
 * one because of it, unless the hub's own record says that nothing was saved
 * (decideCloudVolumeStart). */
export function parseSbCloudHead(
  result: SbCloudStdout & { exit_code: number },
):
  | { kind: "head"; generation: number; snapshot: string }
  | { kind: "none" }
  | { kind: "unknown" } {
  if (result.exit_code !== SB_CLOUD_EXIT.ok) return { kind: "unknown" };
  const json = resultJson(result);
  // e.g. a volume that didn't open isn't an empty one
  if (!json || contradiction(json)) return { kind: "unknown" };
  if (json.head === null) return { kind: "none" };
  const h = json.head;
  if (
    typeof h?.snapshot === "string" &&
    /^[0-9a-f]{64}$/.test(h.snapshot) &&
    Number.isSafeInteger(h.generation) &&
    h.generation >= 0
  ) {
    return { kind: "head", generation: h.generation, snapshot: h.snapshot };
  }
  return { kind: "unknown" };
}

/** A push is confirmed only if it reports a HEAD newer than the one the
 * VM restored from (or pushed last). */
export function pushConfirmed(
  outcome: SbCloudOutcome,
  previousGeneration: number | undefined,
): boolean {
  if (outcome.kind !== "ok" || outcome.head?.generation == null) return false;
  return (
    previousGeneration == null || outcome.head.generation > previousGeneration
  );
}

export type SbCloudProgress = {
  phase: string;
  files_done?: number;
  files_total?: number;
  bytes_done?: number;
  bytes_total?: number;
  bytes_per_second?: number;
  /** this phase ended */
  end?: boolean;
  /** the final line */
  done?: boolean;
  exit_code?: number;
  /** on the final line: bytes the command transferred */
  bytes?: number;
  head?: { generation?: number; snapshot?: string };
};

/** The latest progress from `--progress` JSON lines on stderr. Non-JSON lines (warnings) are ignored; a
 * partial last line is left for the next chunk. Returns the rest to keep. */
export function parseSbCloudProgress(buffer: string): {
  latest?: SbCloudProgress;
  rest: string;
} {
  const lines = buffer.split("\n");
  const rest = lines.pop() ?? "";
  let latest: SbCloudProgress | undefined;
  for (const line of lines) {
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    try {
      const j = JSON.parse(t);
      if (typeof j?.phase !== "string") continue;
      latest = {
        ...j,
        done: j.phase === "done",
      };
    } catch {
      // not a progress line
    }
  }
  return { latest, rest };
}

/** "Restoring /home: 3.1 of 30 GB, 170 MB/s" style text for the VM status. */
export function describeSbCloudProgress(
  what: string,
  p: SbCloudProgress,
): string {
  const gb = (n: number) =>
    n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.round(n / 1e6)} MB`;
  const parts = [what];
  if (p.bytes_done != null) {
    parts.push(
      p.bytes_total != null
        ? `${gb(p.bytes_done)} of ${gb(p.bytes_total)}`
        : gb(p.bytes_done),
    );
  }
  if (p.bytes_per_second) parts.push(`${gb(p.bytes_per_second)}/s`);
  return parts.length > 1 ? `${parts[0]}: ${parts.slice(1).join(", ")}` : what;
}

/** Never part of a saved /home: SSH host private keys (an older bootstrap
 * kept a VM's identity in ~/.cocalc-managed-vm/ssh-host-keys, and anyone
 * with the volume could then impersonate the VM). Run after every restore
 * and before every push of the home volume, as a backstop: the bootstrap of
 * a VM without a home volume keeps its host keys in /etc/ssh. */
export const HOME_SCRUB_COMMAND = `rm -rf -- "$HOME/.cocalc-managed-vm/ssh-host-keys" && { test ! -d "$HOME/.ssh" || find "$HOME/.ssh" -maxdepth 1 -type f -name '*_host_*' -delete; }`;

/** Before the final save at stop: nothing of the user's may write to /home
 * after it is scanned. Run as the VM user (passwordless sudo), over the
 * hub's own SSH session:
 * - sshd's key file for the user (root-owned, the only one it reads on a
 *   cloud /home VM) is replaced by the hub's controller key alone, so no
 *   user or project can log in again;
 * - then every process of the user outside this SSH session (kernels,
 *   terminals, servers, other SSH sessions) is stopped: TERM, then KILL
 *   after 10 s;
 * - exits 0 only when a final listing of the user's processes succeeded
 *   and found none left (zombies aside). Any listing that fails, or a
 *   process still running after KILL, makes it exit non-zero with a short
 *   message on stderr; if this session's ancestors can't be determined,
 *   nothing is signalled.
 * POSIX sh; signals go through the external kill (via env).
 * Processes the user started as root (sudo) are not covered. */
export function quiesceUserCommand(controllerPublicKey: string): string {
  const key = `${controllerPublicKey ?? ""}`.trim();
  if (
    !/^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp\d+) [A-Za-z0-9+/=]+( [^\n'\\]*)?$/.test(
      key,
    )
  ) {
    throw new Error("invalid controller SSH public key");
  }
  const encoded = Buffer.from(`${key}\n`).toString("base64");
  return [
    "set -e",
    `t=$(mktemp)`,
    `printf %s ${encoded} | base64 -d > "$t"`,
    `sudo -n install -d -m 0755 -o root -g root /etc/ssh/authorized_keys.d`,
    `sudo -n install -m 0644 -o root -g root "$t" /etc/ssh/authorized_keys.d/user`,
    `rm -f "$t"`,
    "set +e",
    `fail() { echo "quiesce: $1" >&2; exit 1; }`,
    `num() { case "$1" in ''|*[!0-9]*) return 1;; esac; }`,
    `u=$(id -u) && num "$u" || fail "could not determine the user"`,
    // this shell's session and its ancestors are never signalled: the
    // per-connection sshd process runs as the user in another session, and
    // killing it would cut the hub's own connection
    `s=$(ps -o sid= -p $$) || fail "could not determine this session"`,
    `s=$(printf %s "$s" | tr -d ' ') && num "$s" || fail "could not determine this session"`,
    `a=" "; p=$$; n=0`,
    `while [ "$p" -gt 1 ]; do`,
    `  n=$((n + 1)); [ "$n" -le 256 ] || fail "could not determine this session's ancestors"`,
    `  a="$a$p "`,
    `  q=$(ps -o ppid= -p "$p") || fail "could not determine this session's ancestors"`,
    `  p=$(printf %s "$q" | tr -d ' ') && num "$p" || fail "could not determine this session's ancestors"`,
    `done`,
    // sets $others to the eligible pids (one per line); non-zero unless the
    // listing succeeded and parsed. Zombies can't write and are skipped.
    `list() {`,
    `  out=$(ps -o pid=,sid=,stat= -u "$u") || return 1`,
    `  others=$(printf '%s\\n' "$out" | awk -v s="$s" -v a="$a" 'NF == 0 {next} NF != 3 || $1 !~ /^[0-9]+$/ || $2 !~ /^[0-9]+$/ {bad = 1; next} $2 != s && index(a, " " $1 " ") == 0 && $3 !~ /^Z/ {print $1} END {exit bad ? 2 : 0}') || return 1`,
    `}`,
    `list || fail "could not list the user's processes"`,
    `if [ -n "$others" ]; then env kill -TERM $others 2>/dev/null; fi`,
    `for i in 1 2 3 4 5 6 7 8 9 10; do`,
    `  list || fail "could not list the user's processes"`,
    `  [ -z "$others" ] && break`,
    `  sleep 1`,
    `done`,
    `if [ -n "$others" ]; then env kill -KILL $others 2>/dev/null; fi`,
    `for i in 1 2 3 4 5; do`,
    `  list || fail "could not list the user's processes"`,
    `  [ -z "$others" ] && break`,
    `  sleep 1`,
    `done`,
    `if [ -n "$others" ]; then fail "$(printf '%s\\n' "$others" | wc -l | tr -d ' ') user process(es) still running"; fi`,
    "exit 0",
  ].join("\n");
}

/** The end of a long text, starting at a line boundary (so no line is
 * cut mid-token). */
function boundedTail(text: string, max: number): string {
  if (text.length <= max) return text;
  const tail = text.slice(-max);
  const nl = tail.indexOf("\n");
  return nl >= 0 ? tail.slice(nl + 1) : "";
}

// name parts capped at 64 characters: linear on any input
const SECRET_KEY_NAMES =
  /\b([A-Za-z0-9_.-]{0,64}(?:token|secret|signature|credential|password|passwd|auth|key)[A-Za-z0-9_.-]{0,64})(\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s&,;]+)/gi;

/** Text from sb-cloud that the hub keeps (errors stored on the volume and
 * shown on the VM). Applied to the whole message before it is split,
 * stored or logged:
 * - any whitespace-delimited token holding a percent-encoded URL, '@', '?'
 *   or '&' is masked whole (an encoded copy of a URL or its query);
 * - a URL keeps its scheme, host and path: its entire userinfo and its
 *   entire query and fragment are masked;
 * - userinfo without a scheme (user:secret@host) is masked;
 * - values of secret-looking keys (token=, secret:, X-Amz-Signature=, ...)
 *   are masked;
 * - long credential-like runs (24+ base64/hex characters) are masked;
 * - the result is capped at 2000 characters. */
export function sanitizeSbCloudText(text: string): string {
  // The URL and userinfo rules run on one whitespace-delimited token at a
  // time, anchored, so a huge token can't make them backtrack.
  const tokens = text
    .split(/(\s+)/)
    .map((token) => (/^\s*$/.test(token) ? token : sanitizeToken(token)))
    .join("");
  return tokens
    .replace(SECRET_KEY_NAMES, "$1$2[redacted]")
    .replace(/[A-Za-z0-9+/_-]{24,}={0,2}/g, "[redacted]")
    .trim()
    .slice(-2000);
}

function sanitizeToken(token: string): string {
  // a percent-encoded URL, '@', '?' or '&' anywhere: the whole token
  if (/%(?:3A%2F%2F|40|3F|26)/i.test(token)) return "[redacted]";
  // keep leading punctuation such as quotes, brackets or "key="
  const lead = /^[^A-Za-z0-9]*(?:[A-Za-z0-9_.-]+=)?/.exec(token)![0];
  let rest = token.slice(lead.length);
  const scheme = /^[a-z][a-z0-9+.-]*:\/\//i.exec(rest);
  if (scheme) {
    let body = rest.slice(scheme[0].length);
    // userinfo: everything up to the LAST '@' (a password may hold '/' or
    // '@'), when there is one before any query
    const at = body.split(/[?#]/)[0].lastIndexOf("@");
    if (at >= 0) body = `[redacted]@${body.slice(at + 1)}`;
    // the whole query and fragment
    const q = body.search(/[?#]/);
    if (q >= 0) body = `${body.slice(0, q)}?[redacted]`;
    rest = `${scheme[0]}${body}`;
  } else {
    // userinfo without a scheme: user:secret@host
    const at = rest.lastIndexOf("@");
    if (at > 0 && rest.slice(0, at).includes(":")) {
      rest = `[redacted]@${rest.slice(at + 1)}`;
    }
  }
  return `${lead}${rest}`;
}
