/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The program that puts a saved /home on a new server, run there as root. The rules
// are in docs/managed-vm-cloud-home.md ("How a restore ends").
//
// The files go into a new folder beside /home/user. Once all of them are there, the two
// folders are exchanged in one step, so /home/user is always one or the other, whole.
// - "prepare", the long half: the new folder is filled and made ready. It may be run
//   again at any time.
// - "finish": the exchange, and the mark that this server has /home. Only after the hub
//   has permitted it (restore-grant.ts).
// - "settle": which of the two folders it is, and no older worker can change that any
//   more: before a stop or another try goes on.
// - "look": what the mark says. "adopt": an admin has looked, and /home/user is right.
//
// What it finds is recognised by the folders' identities, never by their names. If they
// aren't what the records say, nothing is touched and a person decides.

import {
  sanitizeSbCloudText,
  SB_CLOUD_STATE_HOME,
  type SbCloudStdout,
} from "./sb-cloud";
import {
  EARLIER_RUN_EXIT,
  guardedFolder,
  RUN_TIME_OVER_EXIT,
  runLock,
  sbCloudPullCommands,
  shellQuote,
  type SbCloudVolume,
} from "./vm-commands";
import { FOLDER_IDENTITY_FUNCTIONS } from "./vm-home-guard";
import { parseCloudHomeInstance } from "./volumes";

const PROGRAM = String.raw`
import ctypes, fcntl, json, os, pwd, secrets, signal, stat, subprocess, sys, time
${FOLDER_IDENTITY_FUNCTIONS}
opts = json.loads(sys.argv[1])
home, state, mark = opts["home"], opts["state"], opts["mark"]
parent, new = os.path.dirname(home), os.path.join(os.path.dirname(home), ".cocalc-restore")
number, what = opts.get("number"), {k: opts[k] for k in ("volume", "instance", "snapshot")}
end = time.monotonic() + opts["seconds"]
done = {}

def answer(**kw):
    print(json.dumps({**done, **kw}))
    sys.stdout.flush()
    sys.exit(0)

class Refused(Exception):
    pass

def refuse(reason, **kw):
    done.update(kw)
    raise Refused(reason)

def sync_dir(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)

def record(name):
    return mark if name == "mark" else os.path.join(state, name + ".json")

def read(name):
    try:
        fd = os.open(record(name), os.O_RDONLY | os.O_NOFOLLOW)
    except FileNotFoundError:
        return None
    except OSError:
        refuse("record")
    with os.fdopen(fd) as f:
        try:
            text = f.read(65537)
            value = json.loads(text)
        except (OSError, ValueError):
            refuse("record")
    if len(text) > 65536 or not isinstance(value, dict):
        refuse("record")
    return value

def write(name, value):
    path = record(name)
    tmp = "%s.%s.tmp" % (path, secrets.token_hex(8))
    with os.fdopen(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o644), "w") as f:
        json.dump(value, f)
        f.flush()
        os.fsync(f.fileno())
    os.rename(tmp, path)
    sync_dir(os.path.dirname(path))

def forget(name):
    try:
        os.unlink(record(name))
    except FileNotFoundError:
        return
    sync_dir(os.path.dirname(record(name)))

def lock(path, inherit=False):
    fd = os.open(path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    # (what is started below has it too then, so it is held until the last one ends)
    os.set_inheritable(fd, inherit)
    while True:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return fd
        except BlockingIOError:
            if time.monotonic() >= end:
                sys.exit(${EARLIER_RUN_EXIT})
            time.sleep(0.1)

# Two locks. "run": one restore or save at a time, for as long as that takes. "number":
# short. Whoever holds "number" never waits for "run".
def run_lock():
    fd = lock(opts["run_lock"], True)
    os.fchown(fd, owner.st_uid, owner.st_gid)
def number_lock():
    return lock(os.path.join(state, "number.lock"))

def claim(at_least):
    """Under the number's lock: no try with a lower number does anything after this."""
    seen = read("number")
    seen = seen["number"] if seen else 0
    if number < seen or (at_least and number != seen):
        refuse("newer")
    if number > seen:
        write("number", {"number": number})

def same(value):
    return all(value.get(k) == what[k] for k in what)

def is_marked():
    then = read("mark")
    if then is None:
        return False
    if not same(then):
        refuse("mark")
    return True

def identity(path):
    if not os.path.lexists(path):
        return None
    found = folder_identity(path)
    if found is None:
        refuse("unreadable")
    return found

def plain_home():
    # (anything else can't be exchanged, and isn't what is saved later)
    here = os.lstat(home)
    if not stat.S_ISDIR(here.st_mode) or here.st_dev != os.lstat(parent).st_dev:
        refuse("not-plain")
    return here

def noted():
    """The note's folders: None without one, else whether they were exchanged."""
    note = read("note")
    if note is None:
        return None
    if not same(note):
        refuse("note")
    now, beside = identity(home), identity(new)
    if now == note["new"]:
        return True
    if now != note["old"] or beside != note["new"]:
        refuse("folder")
    return False

def put_aside(path):
    os.rename(path, "%s/.cocalc-before-%s" % (parent, secrets.token_hex(8)))
    sync_dir(parent)

def command(args):
    return subprocess.run(args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL, text=True)

def as_owner():
    os.setpgrp()
    if os.geteuid() == 0:
        os.initgroups(pwd.getpwuid(owner.st_uid).pw_name, owner.st_gid)
        os.setgid(owner.st_gid)
        os.setuid(owner.st_uid)

def restore(secret):
    """One run of the tool, as the owner of /home/user."""
    run = subprocess.Popen(["sh", "-c", opts["command"]], close_fds=False, preexec_fn=as_owner,
                           stdin=subprocess.PIPE, stdout=subprocess.PIPE)
    try:
        out, _ = run.communicate(secret, max(1, end - time.monotonic()))
        code = run.returncode
    except subprocess.TimeoutExpired:
        os.killpg(run.pid, signal.SIGKILL)
        out, _ = run.communicate()
        code = ${RUN_TIME_OVER_EXIT}
    subprocess.run(["sh", "-c", opts["cleanup"]], stdin=subprocess.DEVNULL, preexec_fn=as_owner,
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    line = (out.decode("utf8", "replace").strip().split("\n") or [""])[-1][:200000]
    try:
        said = json.loads(line)
        assert isinstance(said, dict)
    except (ValueError, AssertionError):
        said = {}
    done["pull"] = {"exit_code": code if code >= 0 else 128 - code, "stdout": line}
    # (the hub looks closer, but a later try takes a folder for whole that this has passed)
    wrong = any(said.get(k) for k in ("error", "refused", "incomplete", "stale", "stale_total",
                                      "stale_incomplete", "skipped", "unreadable"))
    if code == 0 and said.get("restored") == what["snapshot"] and not wrong:
        return "ok"
    return "folder" if said.get("refused") in ("other-version", "not-saved",
                                               "restored-for-another", "not-exchanged") else "failed"

def half(word):
    write("half", {**what, "folder": identity(new), "word": word})

def rename_aside(name, fd):
    os.rename(name, "%s.before-%s" % (name, secrets.token_hex(8)), src_dir_fd=fd, dst_dir_fd=fd)

def child(fd, name, kind):
    """name in the folder fd, if it is itself of this kind."""
    try:
        found = os.stat(name, dir_fd=fd, follow_symlinks=False)
    except FileNotFoundError:
        return None
    return kind(found.st_mode)

def folder(fd, name):
    return os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)

def write_keys(top):
    """The hub's present list, and nothing else, in a real file of a real folder."""
    if child(top, ".ssh", stat.S_ISDIR) is False:
        rename_aside(".ssh", top)
    if child(top, ".ssh", stat.S_ISDIR) is None:
        os.mkdir(".ssh", 0o700, dir_fd=top)
    ssh = folder(top, ".ssh")
    os.fchown(ssh, owner.st_uid, owner.st_gid)
    os.fchmod(ssh, 0o700)
    if child(ssh, "authorized_keys", stat.S_ISREG) is False:
        rename_aside("authorized_keys", ssh)
    keys, tmp = opts["keys"].encode(), ".keys-" + secrets.token_hex(8)
    with os.fdopen(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=ssh), "wb") as f:
        f.write(keys)
        f.flush()
        os.fchown(f.fileno(), owner.st_uid, owner.st_gid)
        os.fsync(f.fileno())
    os.rename(tmp, "authorized_keys", src_dir_fd=ssh, dst_dir_fd=ssh)
    os.fsync(ssh)
    with os.fdopen(os.open("authorized_keys", os.O_RDONLY | os.O_NOFOLLOW, dir_fd=ssh), "rb") as f:
        if f.read(len(keys) + 1) != keys:
            raise OSError("the SSH keys aren't as they were written")
    return ssh

def remove_host_keys(top, ssh):
    """An earlier version kept a server's own keys in /home."""
    for name in os.listdir(ssh):
        # (the names that sshd gives them: any other file is the owner's)
        if (name.startswith("ssh_host_") and name.endswith(("_key", "_key.pub"))
                and child(ssh, name, stat.S_ISREG)):
            os.unlink(name, dir_fd=ssh)
    if child(top, ".cocalc-managed-vm", stat.S_ISDIR):
        fd = folder(top, ".cocalc-managed-vm")
        if child(fd, "ssh-host-keys", stat.S_ISDIR):
            subprocess.run(["rm", "-rf", "--", "/proc/self/fd/%d/ssh-host-keys" % fd],
                           pass_fds=[fd], check=True)

def make_ready(path):
    top = folder(None, path)
    os.fchown(top, owner.st_uid, owner.st_gid)
    os.fchmod(top, stat.S_IMODE(owner.st_mode) & 0o755)
    remove_host_keys(top, write_keys(top))
    # (all that is new on this file system)
    if command(["sync", "-f", path]).returncode != 0:
        raise OSError("the files could not be written to the disk")

def programs():
    """How many of the owner's programs run that this didn't start."""
    count, mine = 0, os.getsid(0)
    for pid in filter(str.isdigit, os.listdir("/proc")):
        try:
            if os.stat("/proc/" + pid).st_uid == owner.st_uid and os.getsid(int(pid)) != mine:
                count += 1
        except OSError:
            pass
    return count

def exchange():
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.renameat2(-100, os.fsencode(new), -100, os.fsencode(home), 2) != 0:
        raise OSError(ctypes.get_errno(), "the folders could not be exchanged")

def make_mark(expected):
    # (it may have been exchanged just before the server went down)
    sync_dir(parent)
    if identity(home) != expected:
        refuse("folder")
    write("mark", {**what, "folder": expected})

def prepare():
    global owner
    guard = number_lock()
    claim(False)
    os.close(guard)
    owner = plain_home()
    run_lock()
    # (that can have taken long, and a later try has been here meanwhile)
    guard = number_lock()
    claim(False)
    os.close(guard)
    if is_marked() or noted():
        answer(state="ready")
    plain_home()
    forget("note")
    was = read("half")
    if what["snapshot"] is None:
        # (nothing to restore: it is /home/user itself)
        make_ready(home)
        write("half", {**what, "folder": identity(home), "word": "empty"})
        answer(state="ready", programs=programs())
    known = was and same(was) and os.path.lexists(new) and was.get("folder") == identity(new)
    if known and was["word"] == "ready":
        top = folder(None, new)
        os.close(write_keys(top))
        answer(state="ready", programs=programs())
    if not (known and was["word"] == "filling") and os.path.lexists(new):
        put_aside(new)
    secret = sys.stdin.buffer.read()
    for last in (False, True):
        room = os.statvfs(parent)
        room = room.f_bavail * room.f_frsize
        if os.path.lexists(new):
            room += int((command(["du", "-s", "-x", "-B1", new]).stdout.split() or ["0"])[0])
        else:
            os.mkdir(new, 0o700)
            os.chown(new, owner.st_uid, owner.st_gid)
            sync_dir(parent)
            half("filling")
        done["room"] = room
        if opts["needed"] is not None and opts["needed"] > room:
            refuse("no-room")
        result = restore(secret)
        if result == "ok":
            break
        if result == "failed" or last:
            answer(state="failed")
        put_aside(new)
    half("making-ready")
    make_ready(new)
    half("ready")
    answer(state="ready", programs=programs())

def finish():
    global owner
    # (it is over in seconds, and what ends it halfway has to be found out later)
    for ending in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
        signal.signal(ending, signal.SIG_IGN)
    owner = os.lstat(home)
    run_lock()
    guard = number_lock()
    claim(True)
    if is_marked():
        answer(state="finished")
    exchanged = noted()
    if exchanged is None:
        ready = read("half")
        if not ready or not same(ready):
            refuse("half")
        plain_home()
        if ready["word"] == "empty":
            make_mark(ready["folder"])
            answer(state="finished")
        if ready["word"] != "ready" or identity(new) != ready["folder"]:
            refuse("half")
        write("note", {**what, "old": identity(home), "new": ready["folder"]})
    if not exchanged:
        exchange()
    make_mark(read("note")["new"])
    try:
        put_aside(new)
    except OSError:
        pass # (it is only in the way)
    answer(state="finished")

def settle():
    guard = number_lock()
    claim(False)
    if is_marked():
        answer(state="finished")
    if noted():
        make_mark(read("note")["new"])
        answer(state="finished")
    answer(state="not-exchanged")

def look():
    if not is_marked():
        refuse("mark")
    answer(state="finished")

def adopt():
    guard = number_lock()
    claim(False)
    plain_home()
    write("mark", {**what, "folder": identity(home)})
    answer(state="finished")

try:
    os.makedirs(state, 0o700, exist_ok=True)
    {"prepare": prepare, "finish": finish, "settle": settle, "look": look, "adopt": adopt}[opts["action"]]()
except Refused as e:
    print(json.dumps({**done, "refused": str(e)}))
    sys.exit(1)
except (OSError, subprocess.CalledProcessError) as e:
    print(json.dumps({**done, "error": getattr(e, "strerror", None) or str(e)}))
    sys.exit(1)
`;

/** What the program found that isn't what the records say. */
const DISAGREEMENTS = ["mark", "note", "half", "folder", "record"] as const;

const REFUSALS = [
  ...DISAGREEMENTS,
  /** a later try, or a stop, has been here */
  "newer",
  /** a folder's identity can't be read */
  "unreadable",
  /** /home/user isn't a plain folder */
  "not-plain",
  "no-room",
] as const;

export type RestoreRefusal = (typeof REFUSALS)[number];

/** Whether the files of this server may be the only copy of something, so that nothing
 * may touch it before a person has looked. */
export const needsAPerson = (refused: RestoreRefusal): boolean =>
  (DISAGREEMENTS as readonly string[]).includes(refused) ||
  refused === "unreadable";

export interface RestoreAnswer {
  /**
   * - ready: only the exchange and the mark are left, or less
   * - finished: this server has /home, and it is marked
   * - not-exchanged: it doesn't, and no earlier try can change that any more
   * - failed: see `pull`
   */
  state?: "ready" | "finished" | "not-exchanged" | "failed";
  refused?: RestoreRefusal;
  /** a step on the server failed */
  error?: string;
  /** the last run of the tool, if there was one */
  pull?: { exit_code: number; stdout: string };
  /** the room for /home on the disk, in bytes */
  room?: number;
  /** the owner's programs that ran */
  programs?: number;
}

const STATES = ["ready", "finished", "not-exchanged", "failed"];

/** Undefined if the program printed no answer, so nobody knows how far it got. */
export function parseRestoreAnswer({
  stdout,
  stdout_cut,
}: SbCloudStdout): RestoreAnswer | undefined {
  if (stdout_cut) return;
  let said: any;
  try {
    said = JSON.parse(stdout.trim().split("\n").pop() ?? "");
  } catch {
    return;
  }
  const { state, refused, error, pull, room, programs } = said ?? {};
  const known = {
    ...(STATES.includes(state) ? { state } : {}),
    ...(REFUSALS.includes(refused) ? { refused } : {}),
    ...(typeof error === "string"
      ? { error: sanitizeSbCloudText(error).slice(0, 300) }
      : {}),
  };
  if (Object.keys(known).length !== 1) return;
  return {
    ...known,
    ...(Number.isInteger(pull?.exit_code) && typeof pull.stdout === "string"
      ? { pull: { exit_code: pull.exit_code, stdout: pull.stdout } }
      : {}),
    ...(Number.isSafeInteger(room) ? { room } : {}),
    ...(Number.isSafeInteger(programs) ? { programs } : {}),
  };
}

/** One start of a server: which volume, which server, from which save (null: with an
 * empty /home), and the number of the try. */
export interface RestoreTry {
  volume: Pick<SbCloudVolume, "role" | "bucket" | "keyFile"> & { id: string };
  instance: string;
  snapshot: string | null;
  number: number;
}

function run(
  action: "prepare" | "finish" | "settle" | "look" | "adopt",
  {
    volume,
    instance,
    snapshot,
    number,
  }: Omit<RestoreTry, "number"> & {
    number?: number;
  },
  seconds: number,
  more: object = {},
): string {
  const { role, id } = volume;
  const { folder, mark } = guardedFolder({ role, name: id, instance });
  if (snapshot !== null && !/^[0-9a-f]{64}$/.test(snapshot)) {
    throw new Error("invalid snapshot");
  }
  const opts = {
    action,
    home: folder,
    mark,
    state: `${SB_CLOUD_STATE_HOME}/restore`,
    run_lock: runLock(role),
    volume: id,
    instance,
    snapshot,
    number,
    seconds: Math.max(1, Math.floor(seconds)),
    ...more,
  };
  return `sudo -n python3 -I -c ${shellQuote(PROGRAM)} ${shellQuote(JSON.stringify(opts))}`;
}

/** Its stdin has the secrets, if there is anything to restore. */
export function prepareRestoreCommand(
  what: RestoreTry,
  {
    keys,
    needed,
    seconds,
  }: {
    /** the VM's present SSH keys, for the new folder */
    keys: string[];
    /** the room on the disk that the files need, if known */
    needed: number | null;
    seconds: number;
  },
): string {
  const { volume, instance, snapshot } = what;
  return run("prepare", what, seconds, {
    keys: `${keys.join("\n")}\n`,
    needed,
    ...(snapshot === null
      ? {}
      : sbCloudPullCommands({
          ...volume,
          name: volume.id,
          vmId: parseCloudHomeInstance(instance).vm_id,
          snapshot,
          fits: needed !== null,
        })),
  });
}

/** The exchange and the mark. Only for a try that has its grant (restore-grant.ts). */
export const finishRestoreCommand = (grant: RestoreTry, seconds: number) =>
  run("finish", grant, seconds);

/** `number`: a new one, higher than that of the try that it is about. */
export const settleRestoreCommand = (what: RestoreTry, seconds: number) =>
  run("settle", what, seconds);

export const lookAtMarkCommand = (
  what: Omit<RestoreTry, "number">,
  seconds: number,
) => run("look", what, seconds);

/** Marks /home/user as it is. Only once an admin has looked at it. */
export const adoptHomeCommand = (what: RestoreTry, seconds: number) =>
  run("adopt", what, seconds);
