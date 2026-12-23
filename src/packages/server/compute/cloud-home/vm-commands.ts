/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The sb-cloud commands that the worker runs on a managed VM over SSH, by the
// safety rules in sb-cloud.ts. The two that write what is saved, init and push,
// can't be built from data: only from the permit of the write that allows them
// (volumes.ts). The function that builds any command stays in this file.

import {
  CLOUD_HOME_FOLDER,
  SB_CLOUD_BIN,
  SB_CLOUD_STATE_HOME,
  sbCloudKeyFileEnv,
} from "./sb-cloud";
import {
  ifMarkedFolderCommand,
  markFolderCommand,
  type GuardedFolder,
} from "./vm-home-guard";
import { SB_CLOUD_RUN_DIR } from "./vm-secrets";
import { requireCloudVolumeRole, type CloudVolumeRole } from "./volume-role";
import {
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

/** Where a restore of the role is recorded on the VM (vm-home-guard.ts). */
function restoreMark(role: CloudVolumeRole): string {
  return `${SB_CLOUD_STATE_HOME}/restored-${requireCloudVolumeRole(role)}.json`;
}

/** The shell command (run as the VM user) for one sb-cloud operation that can't
 * change what is saved. */
export function sbCloudCommand(
  opts: SbCloudVolume & {
    /** head: the volume's HEAD in R2 only (`status --json`, no folder) */
    op: "pull" | "status" | "head";
  },
): string {
  switch (opts.op) {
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
