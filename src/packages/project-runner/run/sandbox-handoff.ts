/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/*
Handing a run's private files to a sandbox run on a separate host.

The daemon writes a run's credentials (a sensor run's identity, token,
connector key and CLI connector tools) into a private directory of its own,
made for that run only, which the run's container mounts read-only. On a
keep-id host the container's project user is the daemon's uid, so it reads
them as they are. On a separate host it is another host uid, and the
daemon's 0600 files are unreadable to it.

So, after the daemon has written the directory (its own, private: nobody
else can write it), and before the run:
- every entry is checked with lstat (a directory or a regular file, never a
  symlink, owned by the daemon) and made read-only: directories 0500, files
  0400 (0500 if executable);
- `podman unshare chown -R -P -h` gives the tree to the rootless namespace's
  ids that map to the separate host uid and gid (the identity's inner ids;
  podman unshare runs as root of the daemon's rootless namespace, the daemon
  itself can't chown to a subordinate id);
- the directory's owner on the host (lstat) must then be the separate uid
  and gid, with mode 0500; anything else refuses the run.
After the run, `podman unshare rm -rf` removes exactly that directory (the
daemon can't unlink entries of a directory it no longer owns).
*/

import { lstat as fsLstat, chmod, readdir } from "node:fs/promises";
import { dirname, isAbsolute, join, normalize } from "node:path";
import { podman } from "@cocalc/backend/podman";

// A run's directory is small: its credentials and a few wrapper scripts.
const MAX_ENTRIES = 256;
const MAX_DEPTH = 8;
const PODMAN_TIMEOUT_S = 30;

export interface HandoffIds {
  // the host ids the run's project user is
  uid: number;
  gid: number;
  // the rootless namespace's ids that map to them
  innerUid: number;
  innerGid: number;
}

export type PodmanUnshare = (
  args: string[],
  opts: { timeout: number },
) => Promise<{ stdout?: string }>;

export interface HandoffDeps {
  podman: PodmanUnshare;
  daemonUid: number;
  // lstat, never stat: no symlink is ever followed
  lstat: typeof fsLstat;
}

export const REAL_HANDOFF_DEPS = (): HandoffDeps => ({
  podman: async (args, opts) => await podman(args, opts),
  daemonUid: process.getuid?.() ?? -1,
  lstat: fsLstat,
});

function validId(x: unknown): x is number {
  return Number.isInteger(x) && (x as number) > 0;
}

/** dir as handed over: an absolute, normalized path below the root. */
export function checkHandoffPath(dir: string): void {
  if (
    typeof dir !== "string" ||
    !isAbsolute(dir) ||
    normalize(dir) !== dir ||
    dir.endsWith("/") ||
    dirname(dir) === dir ||
    /[\0\n]/.test(dir)
  ) {
    throw Error("sandbox handoff: not a run directory path");
  }
}

/**
 * The run directory and its parent: directories of the daemon, never
 * symlinks, that nobody else can write. A caller removes (with
 * removeHandedOffRunDir) only a directory that passed this.
 */
export async function checkRunDir(
  dir: string,
  deps: HandoffDeps = REAL_HANDOFF_DEPS(),
): Promise<void> {
  checkHandoffPath(dir);
  await checkPrivateDir(dir, deps);
}

async function checkPrivateDir(
  dir: string,
  { daemonUid, lstat }: HandoffDeps,
): Promise<void> {
  const parent = await lstat(dirname(dir));
  if (
    !parent.isDirectory() ||
    parent.uid !== daemonUid ||
    (parent.mode & 0o022) !== 0
  ) {
    throw Error("sandbox handoff: the run directory's parent is not private");
  }
  const info = await lstat(dir);
  if (
    !info.isDirectory() ||
    info.uid !== daemonUid ||
    (info.mode & 0o077) !== 0
  )
    throw Error("sandbox handoff: the run directory is not private");
}

/**
 * Give the run directory dir (written by the daemon, see above) to the
 * separate ids; throws, and the run must not start, unless the host shows
 * it owned by them afterwards.
 */
export async function handOffRunDir(
  dir: string,
  ids: HandoffIds,
  deps: HandoffDeps = REAL_HANDOFF_DEPS(),
): Promise<void> {
  checkHandoffPath(dir);
  for (const id of [ids.uid, ids.gid, ids.innerUid, ids.innerGid]) {
    if (!validId(id)) throw Error("sandbox handoff: the run's ids are unknown");
  }
  if (ids.uid === deps.daemonUid) {
    throw Error("sandbox handoff: the run's uid is the daemon's");
  }
  await checkPrivateDir(dir, deps);
  const { lstat } = deps;
  let entries = 0;
  // post-order: a directory is made read-only after its entries
  const visit = async (path: string, depth: number): Promise<void> => {
    if (++entries > MAX_ENTRIES || depth > MAX_DEPTH) {
      throw Error("sandbox handoff: the run directory is too large");
    }
    const info = await lstat(path);
    if (info.uid !== deps.daemonUid) {
      throw Error("sandbox handoff: an entry is not the daemon's");
    }
    if (info.isDirectory()) {
      for (const name of await readdir(path)) {
        await visit(join(path, name), depth + 1);
      }
      await chmod(path, 0o500);
    } else if (info.isFile()) {
      await chmod(path, info.mode & 0o111 ? 0o500 : 0o400);
    } else {
      // symlinks, sockets, devices, fifos: never handed over
      throw Error("sandbox handoff: an entry is not a file or a directory");
    }
  };
  await visit(dir, 0);
  await deps.podman(
    [
      "unshare",
      "chown",
      "-R",
      "-P",
      "-h",
      "--",
      `${ids.innerUid}:${ids.innerGid}`,
      dir,
    ],
    { timeout: PODMAN_TIMEOUT_S },
  );
  const after = await lstat(dir);
  if (
    !after.isDirectory() ||
    after.uid !== ids.uid ||
    after.gid !== ids.gid ||
    (after.mode & 0o7777) !== 0o500
  ) {
    throw Error(
      `sandbox handoff: the run directory is ${after.uid}:${after.gid}, not the run's ${ids.uid}:${ids.gid}`,
    );
  }
}

/** Remove a handed-over run directory (exactly dir; rm never follows a
 * symlink). Resolves once it is gone; throws if it isn't. */
export async function removeHandedOffRunDir(
  dir: string,
  deps: HandoffDeps = REAL_HANDOFF_DEPS(),
): Promise<void> {
  checkHandoffPath(dir);
  const { lstat } = deps;
  const parent = await lstat(dirname(dir));
  if (!parent.isDirectory() || parent.uid !== deps.daemonUid) {
    throw Error("sandbox handoff: the run directory's parent is not private");
  }
  await deps.podman(["unshare", "rm", "-rf", "--one-file-system", "--", dir], {
    timeout: PODMAN_TIMEOUT_S,
  });
  const left = await lstat(dir).then(
    () => true,
    (err) => (err as NodeJS.ErrnoException)?.code !== "ENOENT",
  );
  if (left) throw Error("sandbox handoff: the run directory is still there");
}
