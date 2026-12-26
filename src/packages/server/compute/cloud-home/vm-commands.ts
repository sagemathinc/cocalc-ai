/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The sb-cloud commands that the worker runs on a managed VM over SSH, by the
// safety rules in sb-cloud.ts. The two that write what is saved, init and push,
// can't be built from data: only from the permit of the write that allows them
// (volumes.ts). The function that builds any command stays in this file.

import { dirname } from "node:path";
import {
  CLOUD_HOME_FOLDER,
  SB_CLOUD_BIN,
  SB_CLOUD_STATE_HOME,
  sbCloudKeyFileEnv,
} from "./sb-cloud";
import { ifMarkedFolderCommand, type GuardedFolder } from "./vm-home-guard";
import {
  removeVmSecretsCommand,
  SB_CLOUD_RUN_DIR,
  withVmSecretsCommand,
} from "./vm-secrets";
import { requireCloudVolumeRole, type CloudVolumeRole } from "./volume-role";
import {
  parseCloudHomeInstance,
  useCloudVolumeInit,
  useCloudVolumePushStart,
  type CloudVolumeInit,
  type CloudVolumePushStart,
  type PermittedVolume,
} from "./volumes";

function safeName(name: string): string {
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(name)) {
    throw new Error("invalid sb-cloud volume name");
  }
  return name;
}

export function shellQuote(value: string): string {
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
    // (set by the user's session, sb-cloud's cache could be in /home)
    `XDG_CACHE_HOME=${SB_CLOUD_STATE_HOME}/${v.role}/.cache`,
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

/** Exit codes of sbCloudRunCommand itself (sb-cloud's are 0-5): an earlier run hasn't
 * ended in time, or this one. */
export const EARLIER_RUN_EXIT = 96;
export const RUN_TIME_OVER_EXIT = 124;

/** argv: <lock file> <seconds> <command> <command that cleans up>.
 * Not flock(1) and timeout(1): the timeout of newer Ubuntu images ends only the shell
 * it started, and what that started goes on. */
const RUN_PROGRAM = String.raw`
import fcntl, os, signal, subprocess, sys, time
lock, seconds, command, cleanup = sys.argv[1:5]
end = time.monotonic() + float(seconds)
# all that is started here has the lock too, so it is held until the last one ends
fd = os.open(lock, os.O_RDWR | os.O_CREAT, 0o600)
os.set_inheritable(fd, True)
while True:
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        break
    except BlockingIOError:
        if time.monotonic() >= end:
            sys.exit(${EARLIER_RUN_EXIT})
        time.sleep(0.2)
run = subprocess.Popen(["sh", "-c", command], close_fds=False, preexec_fn=os.setpgrp)
try:
    code = run.wait(max(1, end - time.monotonic()))
except subprocess.TimeoutExpired:
    os.killpg(run.pid, signal.SIGKILL)
    run.wait()
    code = ${RUN_TIME_OVER_EXIT}
subprocess.run(["sh", "-c", cleanup], stdin=subprocess.DEVNULL,
               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
sys.exit(code if code >= 0 else 128 - code)
`;

/** One whole run of sb-cloud on the VM: its secrets (from stdin), `command`, and the
 * secrets' removal.
 * It ends by itself after `seconds`, wherever it is: HEAD moves in one step. The hub's
 * SSH client can be gone before, and then nothing else ends it. It starts only once an
 * earlier run has ended, and waits for that as part of its time: two at once would take
 * each other's secrets away, and the later push would find another save than the one it
 * is based on. An earlier one isn't ended early, because what it saves is needed too. */
export function sbCloudRunCommand(
  role: CloudVolumeRole,
  command: string,
  seconds: number,
): string {
  return oneAtATime(
    role,
    // (in the same session as the secrets: see withVmSecretsCommand)
    withVmSecretsCommand(role, command),
    removeVmSecretsCommand(role),
    seconds,
  );
}

/** Held by each run that uses the volume's secrets on the VM. */
export const runLock = (role: CloudVolumeRole) =>
  `${SB_CLOUD_STATE_HOME}/${requireCloudVolumeRole(role)}/run.lock`;

function oneAtATime(
  role: CloudVolumeRole,
  command: string,
  cleanup: string,
  seconds: number,
): string {
  return [
    "python3 -I -c",
    shellQuote(RUN_PROGRAM),
    runLock(role),
    `${Math.max(1, Math.floor(seconds))}`,
    shellQuote(command),
    shellQuote(cleanup),
  ].join(" ");
}

/** Waits until no run of sb-cloud is left on the VM: exits 0 then, and EARLIER_RUN_EXIT
 * if one still runs after `seconds`. */
export const sbCloudRunsEndedCommand = (
  role: CloudVolumeRole,
  seconds: number,
): string => oneAtATime(role, "true", "true", seconds);

/** Where a restore of the role is recorded on the VM (vm-home-guard.ts). */
function restoreMark(role: CloudVolumeRole): string {
  return `${SB_CLOUD_STATE_HOME}/restored-${requireCloudVolumeRole(role)}.json`;
}

/** The shell command (run as the VM user) for one sb-cloud operation that can't
 * change what is saved. */
export function sbCloudCommand(
  opts: SbCloudVolume & {
    /** head: the volume's HEAD in R2 only (`status --json`, no folder) */
    op: "status" | "head";
  },
): string {
  switch (opts.op) {
    case "status":
      return sbCloud(opts, ["status", "--json", shellQuote(CLOUD_HOME_FOLDER)]);
    case "head":
      return sbCloud(opts, ["status", "--json"]);
  }
}

/** The new folder that a restore fills, before it takes the place of /home/user. */
export const RESTORE_FOLDER = `${dirname(CLOUD_HOME_FOLDER)}/.cocalc-restore`;

/** What vm-restore.ts runs as the VM's user: a pull of exactly this save into the new
 * folder, recorded as the one of /home/user, with its secrets from stdin; and what
 * removes those. */
export function sbCloudPullCommands(
  opts: SbCloudVolume & {
    snapshot: string;
    /** The hub knows what room the files need, and that is checked before. sb-cloud's
     * own check counts the holes of sparse files, so it can refuse what does fit */
    fits: boolean;
  },
): { command: string; cleanup: string } {
  const { role, snapshot, fits } = opts;
  const pull = sbCloud(opts, [
    "pull",
    "--json",
    "--progress",
    ...(fits ? ["--no-space-check"] : []),
    "--rev",
    shellQuote(snapshot),
    "--to",
    shellQuote(RESTORE_FOLDER),
    "--record-as",
    shellQuote(CLOUD_HOME_FOLDER),
  ]);
  return {
    // (in the same session as the secrets: see withVmSecretsCommand)
    command: withVmSecretsCommand(role, pull),
    cleanup: removeVmSecretsCommand(role),
  };
}

/** A restored folder: which volume, on which server. */
export interface RestoredVolume {
  role: CloudVolumeRole;
  /** the volume's id */
  name: string;
  /** the VM's server: `<vm id>:g<generation>` */
  instance: string;
}

export function guardedFolder(v: RestoredVolume): GuardedFolder {
  parseCloudHomeInstance(v.instance);
  return {
    folder: CLOUD_HOME_FOLDER,
    mark: restoreMark(v.role),
    volume: safeName(v.name),
    instance: v.instance,
  };
}

function sbCloudVolume(v: PermittedVolume): SbCloudVolume & RestoredVolume {
  return {
    role: v.role,
    bucket: v.bucket,
    name: v.id,
    vmId: v.vm_id,
    keyFile: v.key_file,
    instance: v.instance,
  };
}

/** The shell command that creates the volume's repository. Only one for each
 * startCloudVolumeInit: `init` says which volume. */
export function sbCloudInitCommand(init: CloudVolumeInit): string {
  return sbCloud(sbCloudVolume(useCloudVolumeInit(init)), ["init", "--json"]);
}

/** The shell command that pushes /home. Only one for each startCloudVolumeSave:
 * `start` says which volume, and from which server. It first checks that the
 * folder is still the one this server restored, and if not exits without running
 * sb-cloud (classifySbCloudResult: "folder-refused"). */
export function sbCloudPushCommand(start: CloudVolumePushStart): string {
  const volume = sbCloudVolume(useCloudVolumePushStart(start));
  const folder = guardedFolder(volume);
  return ifMarkedFolderCommand(
    folder,
    sbCloud(volume, [
      "push",
      "--json",
      "--progress",
      "--fail-on-empty",
      "--fail-on-skip",
      shellQuote(folder.folder),
    ]),
  );
}
