/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A check on the VM, right before every push, that the folder about to be
// pushed is the one this server restored.
//
// A push makes the saved /home equal to the folder. If /home is unmounted,
// replaced or emptied, a push from its path would save that instead of the
// user's files. The hub's records can't tell (they say what was restored, not
// what is at the path now), so the VM looks:
// - after a complete restore, "mark" records the folder's identity: its
//   filesystem's id, its inode and its creation time;
// - "check" passes only if a mark exists for this very volume and server, the
//   path is still that same folder, and the folder isn't empty.
//
// The mark is kept OUTSIDE the folder, on the server's own disk. Inside, it
// would become part of the user's files: saved with them, restored on other
// servers, and lost when the user tidies up. A new server has no mark, so it
// can't push before its own restore.
//
// Filesystem ids, not device numbers: those may change at a reboot.
//
// It looks once: a folder replaced or emptied after the check, while sb-cloud
// starts or runs, isn't noticed here (an empty one is refused by sb-cloud's
// --fail-on-empty). Where the filesystem doesn't tell a folder's creation
// time, one that was deleted and made again with the same inode number passes.
// It catches accidents, not attacks: the user has root on the VM.

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** The VM-side program (python3, present on every managed VM image).
 * argv: mark|check <folder> <mark file> <volume> <instance>. Exits 0 and
 * prints nothing if all is well (what runs next prints its own result), else
 * prints one JSON line {"ok": false, "reason": "..."} and exits 1. */
export const VM_FOLDER_GUARD_PROGRAM = String.raw`
import json, os, subprocess, sys

def refuse(reason):
    print(json.dumps({"ok": False, "reason": reason}))
    sys.exit(1)

action, folder, mark, volume, instance = sys.argv[1:6]
try:
    fd = os.open(folder, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
except FileNotFoundError:
    refuse("missing")
except OSError:
    refuse("not-a-folder")

def born():
    # in seconds; 0 where the filesystem or the stat command doesn't know it
    r = subprocess.run(["stat", "-L", "-c", "%W", "/dev/fd/%d" % fd],
                       pass_fds=[fd], capture_output=True, text=True)
    out = r.stdout.strip()
    return int(out) if out.isdigit() else 0

now = {
    "volume": volume,
    "instance": instance,
    "filesystem": "%x" % os.fstatvfs(fd).f_fsid,
    "inode": os.fstat(fd).st_ino,
    "born": born(),
}

if action == "mark":
    # synced to disk: a mark lost in a crash would block every later save
    parent, name = os.path.split(mark)
    pfd = os.open(parent, os.O_RDONLY | os.O_DIRECTORY)
    tmp = ".%s.%d.tmp" % (name, os.getpid())
    with os.fdopen(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC
                           | os.O_NOFOLLOW, 0o600, dir_fd=pfd), "w") as f:
        json.dump(now, f)
        f.flush()
        os.fsync(f.fileno())
    os.rename(tmp, name, src_dir_fd=pfd, dst_dir_fd=pfd)
    os.fsync(pfd)
elif action == "check":
    try:
        with open(mark) as f:
            then = json.load(f)
        assert isinstance(then, dict)
    except (OSError, ValueError, AssertionError):
        refuse("not-marked")
    if then.get("volume") != volume or then.get("instance") != instance:
        refuse("other-restore")
    if (then.get("filesystem") != now["filesystem"]
            or then.get("inode") != now["inode"]):
        refuse("other-folder")
    # an inode number can be reused after the folder was deleted
    if then.get("born") and now["born"] and then["born"] != now["born"]:
        refuse("other-folder")
    with os.scandir(fd) as entries:
        if next(entries, None) is None:
            refuse("empty")
else:
    refuse("error")
`;

/** Why a folder may not be pushed. "error": the check itself didn't run. */
export const FOLDER_REFUSALS = [
  "missing",
  "not-a-folder",
  "not-marked",
  "other-restore",
  "other-folder",
  "empty",
  "error",
] as const;

export type FolderRefusal = (typeof FOLDER_REFUSALS)[number];

/** The exit code of a guarded push whose folder check failed: sb-cloud did
 * not run (it exits 0-5 itself). */
export const FOLDER_REFUSED_EXIT = 98;

export interface GuardedFolder {
  folder: string;
  /** the mark file: on the server's own disk, never inside the folder */
  mark: string;
  volume: string;
  /** the server: `<vm id>:g<generation>` */
  instance: string;
}

function guardCommand(action: "mark" | "check", f: GuardedFolder): string {
  if (f.mark === f.folder || f.mark.startsWith(`${f.folder}/`)) {
    throw new Error("the mark must be outside the folder");
  }
  return [
    "python3",
    "-I",
    "-c",
    shellQuote(VM_FOLDER_GUARD_PROGRAM),
    action,
    ...[f.folder, f.mark, f.volume, f.instance].map(shellQuote),
  ].join(" ");
}

/** Records the folder as restored: run only after a complete restore. */
export function markFolderCommand(f: GuardedFolder): string {
  return guardCommand("mark", f);
}

/** `command`, run only if the folder is still the one marked, in the same
 * shell right after the check. Otherwise exits FOLDER_REFUSED_EXIT. */
export function ifMarkedFolderCommand(
  f: GuardedFolder,
  command: string,
): string {
  return `${guardCommand("check", f)} || exit ${FOLDER_REFUSED_EXIT}; ${command}`;
}

/** The reason in the check's last line of output. */
export function parseFolderRefusal(stdout: string): FolderRefusal {
  try {
    const { ok, reason } = JSON.parse(stdout.trim().split("\n").pop() ?? "");
    if (ok === false && FOLDER_REFUSALS.includes(reason)) return reason;
  } catch {
    // the check printed no result
  }
  return "error";
}
