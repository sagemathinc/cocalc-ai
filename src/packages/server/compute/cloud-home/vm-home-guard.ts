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
// - the restore, as its last step, marks the folder with its identity: its
//   filesystem's id, its inode and its creation time (vm-restore.ts);
// - the check here passes only if a mark exists for this very volume and server,
//   the path is still that same folder, and the folder isn't empty.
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
// --fail-on-empty). It catches accidents, not attacks: the user has root on the VM.

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Python, also for vm-restore.ts. */
export const FOLDER_IDENTITY_FUNCTIONS = String.raw`
def said(args, **kw):
    r = subprocess.run(args, stdin=subprocess.DEVNULL, capture_output=True, text=True, **kw)
    return r.stdout.strip() if r.returncode == 0 else ""

def folder_identity(path):
    """The same folder has the same one after a restart, and wherever it was moved on its
    filesystem. None if any part can't be read: then nobody knows if it is the same."""
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        uuid = said(["findmnt", "-n", "-o", "UUID", "-T", path])
        born = said(["stat", "-L", "-c", "%W", "/dev/fd/%d" % fd], pass_fds=[fd])
        if not uuid or not born.isdigit() or int(born) == 0:
            return None
        return {"filesystem": uuid, "inode": os.fstat(fd).st_ino, "born": int(born)}
    finally:
        os.close(fd)
`;

/** The VM-side program (python3, present on every managed VM image).
 * argv: <folder> <mark file> <volume> <instance>. Exits 0 and prints nothing if all is
 * well (what runs next prints its own result), else prints one JSON line
 * {"ok": false, "reason": "..."} and exits 1. */
export const VM_FOLDER_GUARD_PROGRAM = String.raw`
import json, os, subprocess, sys
${FOLDER_IDENTITY_FUNCTIONS}
def refuse(reason):
    print(json.dumps({"ok": False, "reason": reason}))
    sys.exit(1)

folder, mark, volume, instance = sys.argv[1:5]
try:
    now = folder_identity(folder)
except FileNotFoundError:
    refuse("missing")
except OSError:
    refuse("not-a-folder")
try:
    with open(mark) as f:
        then = json.load(f)
    assert isinstance(then, dict)
except (OSError, ValueError, AssertionError):
    refuse("not-marked")
if then.get("volume") != volume or then.get("instance") != instance:
    refuse("other-restore")
if now is None:
    refuse("unreadable")
if then.get("folder") != now:
    refuse("other-folder")
with os.scandir(folder) as entries:
    if next(entries, None) is None:
        refuse("empty")
`;

/** Why a folder may not be pushed. "error": the check itself didn't run. */
export const FOLDER_REFUSALS = [
  "missing",
  "not-a-folder",
  "not-marked",
  "other-restore",
  "other-folder",
  "unreadable",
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

function guardCommand(f: GuardedFolder): string {
  if (f.mark === f.folder || f.mark.startsWith(`${f.folder}/`)) {
    throw new Error("the mark must be outside the folder");
  }
  return [
    "python3",
    "-I",
    "-c",
    shellQuote(VM_FOLDER_GUARD_PROGRAM),
    ...[f.folder, f.mark, f.volume, f.instance].map(shellQuote),
  ].join(" ");
}

/** `command`, run only if the folder is still the one marked, in the same
 * shell right after the check. Otherwise exits FOLDER_REFUSED_EXIT. */
export function ifMarkedFolderCommand(
  f: GuardedFolder,
  command: string,
): string {
  return `${guardCommand(f)} || exit ${FOLDER_REFUSED_EXIT}; ${command}`;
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
