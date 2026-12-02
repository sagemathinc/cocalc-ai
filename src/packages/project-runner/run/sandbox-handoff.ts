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

A writable run directory (handOffWritableRunDir: a Codex device login's
staging CODEX_HOME, which the login writes) is handed over the same way with
directories 0700 and files 0600. Once the run's container is proven gone,
takeBackRunDir chowns it back to the daemon and checks every entry before
the daemon reads anything in it; a result it can't trust is removed.
*/

import { lstat as fsLstat, chmod, readdir, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, normalize } from "node:path";
import { podman } from "@cocalc/backend/podman";

// A run's directory is small: its credentials and a few wrapper scripts.
const MAX_ENTRIES = 256;
const MAX_DEPTH = 8;
const PODMAN_TIMEOUT_S = 30;
// What a run may leave in a writable run directory (a Codex login: a few
// small files).
const MAX_TAKE_BACK_BYTES = 16 * 1024 * 1024;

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
  await handOff(dir, ids, deps, {
    dirMode: 0o500,
    fileMode: (mode) => (mode & 0o111 ? 0o500 : 0o400),
  });
}

/**
 * Like handOffRunDir, but the run may write the directory (a Codex device
 * login's staging CODEX_HOME): directories 0700, files 0600. Whatever the run
 * leaves there is untrusted until takeBackRunDir has given it back to the
 * daemon and checked it, after the run's container is gone.
 */
export async function handOffWritableRunDir(
  dir: string,
  ids: HandoffIds,
  deps: HandoffDeps = REAL_HANDOFF_DEPS(),
): Promise<void> {
  await handOff(dir, ids, deps, { dirMode: 0o700, fileMode: () => 0o600 });
}

async function handOff(
  dir: string,
  ids: HandoffIds,
  deps: HandoffDeps,
  modes: { dirMode: number; fileMode: (mode: number) => number },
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
  // post-order: a directory gets its mode after its entries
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
      await chmod(path, modes.dirMode);
    } else if (info.isFile()) {
      await chmod(path, modes.fileMode(info.mode));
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
    (after.mode & 0o7777) !== modes.dirMode
  ) {
    throw Error(
      `sandbox handoff: the run directory is ${after.uid}:${after.gid}, not the run's ${ids.uid}:${ids.gid}`,
    );
  }
}

/**
 * Give a directory handed over with handOffWritableRunDir back to the
 * daemon. Call it only once the run's container is proven gone: nothing may
 * change the tree while it is checked.
 *
 * `podman unshare chown -R -P -h -- 0:0` (the namespace's root is the daemon's
 * uid; -P -h: no symlink is followed, a symlink itself is chowned), then an
 * lstat walk: every entry must be a directory or a regular file with a
 * single link, owned by the daemon, within the entry, depth and size bounds;
 * directories become 0700 and files 0600. A symlink, fifo, socket or device
 * the run made is removed (unlinked, never followed): the run's own tools
 * make some (Codex links helper names to its binary under tmp/arg0), and the
 * daemon only ever reads regular files from the result. Anything else (a
 * foreign owner, a hard-linked file, too much) makes the whole result
 * untrusted: the directory is removed (podman unshare rm -rf) and this
 * throws, so the sign-in fails. Only after this resolves may the daemon read
 * the directory.
 */
export async function takeBackRunDir(
  dir: string,
  deps: HandoffDeps = REAL_HANDOFF_DEPS(),
): Promise<void> {
  checkHandoffPath(dir);
  const { lstat } = deps;
  const parent = await lstat(dirname(dir));
  if (
    !parent.isDirectory() ||
    parent.uid !== deps.daemonUid ||
    (parent.mode & 0o022) !== 0
  ) {
    throw Error("sandbox handoff: the run directory's parent is not private");
  }
  try {
    await deps.podman(
      ["unshare", "chown", "-R", "-P", "-h", "--", "0:0", dir],
      { timeout: PODMAN_TIMEOUT_S },
    );
    let entries = 0;
    let bytes = 0;
    // pre-order: a directory is made 0700 (its owner's) before it is read
    const visit = async (path: string, depth: number): Promise<void> => {
      if (++entries > MAX_ENTRIES || depth > MAX_DEPTH) {
        throw Error("sandbox handoff: the run directory is too large");
      }
      const info = await lstat(path);
      if (info.uid !== deps.daemonUid) {
        throw Error("sandbox handoff: an entry is not the daemon's");
      }
      if (info.isDirectory()) {
        await chmod(path, 0o700);
        for (const name of await readdir(path)) {
          await visit(join(path, name), depth + 1);
        }
      } else if (info.isFile()) {
        if (info.nlink !== 1) {
          throw Error("sandbox handoff: a file has more than one link");
        }
        bytes += info.size;
        if (bytes > MAX_TAKE_BACK_BYTES) {
          throw Error("sandbox handoff: the run directory is too large");
        }
        await chmod(path, 0o600);
      } else if (depth > 0) {
        // not a file or a directory: removed, the link itself (unlink never
        // follows one); the daemon never reads such an entry
        await unlink(path);
      } else {
        throw Error("sandbox handoff: the run directory is not a directory");
      }
    };
    await visit(dir, 0);
  } catch (err) {
    const removed = await removeHandedOffRunDir(dir, deps).then(
      () => "removed",
      () => "could not be removed",
    );
    throw Error(
      `sandbox handoff: the run directory is untrusted and ${removed} (${(err as Error)?.message ?? err})`,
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
