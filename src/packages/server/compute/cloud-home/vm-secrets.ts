/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Putting a volume's R2 credentials and password on the VM, and removing
// them at stop.
//
// They live on tmpfs under /dev/shm (see SB_CLOUD_RUN_DIR). /dev/shm is
// world-writable, so anything on the VM could pre-create the directory or
// plant a symlink before the worker writes. The writer therefore (sec2,
// Dec 16 2026):
// - creates each level with a plain mkdir (never -p), as the account that
//   runs sb-cloud;
// - opens each level with O_DIRECTORY|O_NOFOLLOW and checks the open
//   descriptor: a directory, owned by that account, mode exactly 0700. All
//   later steps go through those descriptors, so nothing can be swapped in
//   between the check and the write;
// - checks the parent is tmpfs;
// - writes each file with O_CREAT|O_EXCL|O_NOFOLLOW at 0600 under a temp
//   name in the verified directory, then renames it into place;
// - on any failed check refuses and reports, never trying another path.
// `install` and shell redirection follow symlinks, hence this program.
// Secrets arrive on stdin (never argv or env) and are never printed.

import type { CloudVolumeRole } from "./sb-cloud";
import { SB_CLOUD_RUN_DIR } from "./sb-cloud";

/** The VM-side program (python3, present on every managed VM image).
 * argv: write|remove <top dir> <role>; stdin for write: JSON
 * {"creds": "...", "password": "..."}. Prints one JSON line. */
export const VM_SECRETS_PROGRAM = String.raw`
import errno, json, os, stat, subprocess, sys

def done(ok, **kw):
    print(json.dumps({"ok": ok, **kw}))
    sys.exit(0 if ok else 1)

ALLOWED = ("creds", "password")
action, top, role = sys.argv[1:4]
parent, name = os.path.split(top.rstrip("/"))
for part in (name, role):
    if not part or part in (".", "..") or "/" in part or "\0" in part:
        done(False, error="invalid secrets path")
uid = os.getuid()

def fstype(fd):
    r = subprocess.run(["stat", "-f", "-c", "%T", "/dev/fd/%d" % fd],
                       pass_fds=[fd], capture_output=True, text=True)
    return r.stdout.strip()

def level(dirfd, part, create):
    if create:
        try:
            os.mkdir(part, 0o700, dir_fd=dirfd)
        except FileExistsError:
            pass
    try:
        fd = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW,
                     dir_fd=dirfd)
    except FileNotFoundError:
        if create:
            done(False, error="%s: vanished" % part)
        return None
    except OSError as e:
        if e.errno in (errno.ELOOP, errno.ENOTDIR):
            done(False, error="%s: not a plain directory (%s)" % (part, e.strerror))
        done(False, error="%s: cannot open (%s)" % (part, e.strerror))
    st = os.fstat(fd)
    if not stat.S_ISDIR(st.st_mode):
        done(False, error="%s: not a directory" % part)
    if st.st_uid != uid:
        done(False, error="%s: owned by uid %d, not %d" % (part, st.st_uid, uid))
    if stat.S_IMODE(st.st_mode) != 0o700:
        done(False, error="%s: mode %o, not 700" % (part, stat.S_IMODE(st.st_mode)))
    return fd

try:
    pfd = os.open(parent, os.O_RDONLY | os.O_DIRECTORY)
except OSError as e:
    done(False, error="%s: %s" % (parent, e.strerror))
kind = fstype(pfd)
if kind != "tmpfs":
    done(False, error="%s is %s, not tmpfs" % (parent, kind or "unknown"))

if action == "write":
    data = json.load(sys.stdin)
    if not isinstance(data, dict) or not data or set(data) - set(ALLOWED):
        done(False, error="invalid secrets input")
    os.umask(0o077)
    tfd = level(pfd, name, True)
    rfd = level(tfd, role, True)
    for key in ALLOWED:
        if key not in data:
            continue
        tmp = ".%s.%d.tmp" % (key, os.getpid())
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                     0o600, dir_fd=rfd)
        try:
            os.fchmod(fd, 0o600)
            payload = str(data[key]).encode()
            while payload:
                payload = payload[os.write(fd, payload):]
            os.close(fd)
            os.rename(tmp, key, src_dir_fd=rfd, dst_dir_fd=rfd)
        except BaseException:
            os.unlink(tmp, dir_fd=rfd)
            raise
    # verify what sb-cloud will read: each file is there, a plain file of
    # this account, 0600, with exactly what was written
    for key in ALLOWED:
        if key not in data:
            continue
        try:
            fd = os.open(key, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=rfd)
        except OSError as e:
            done(False, error="%s: missing after writing (%s)" % (key, e.strerror))
        st = os.fstat(fd)
        expected = len(str(data[key]).encode())
        os.close(fd)
        if (not stat.S_ISREG(st.st_mode) or st.st_uid != uid
                or stat.S_IMODE(st.st_mode) != 0o600 or st.st_nlink != 1
                or st.st_size != expected):
            done(False, error="%s: not as written" % key)
    done(True, files=sorted(k for k in ALLOWED if k in data))
elif action == "remove":
    tfd = level(pfd, name, False)
    rfd = level(tfd, role, False) if tfd is not None else None
    if rfd is None:
        done(True, removed=False)
    for entry in os.listdir(rfd):
        os.unlink(entry, dir_fd=rfd)
    os.rmdir(role, dir_fd=tfd)
    done(True, removed=True)
else:
    done(False, error="unknown action")
`;

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

const ROLES: CloudVolumeRole[] = ["home", "ckpt", "base"];

/** The command (run as the account that runs sb-cloud) that writes a
 * role's secrets, read as JSON from stdin. */
export function writeVmSecretsCommand(
  role: CloudVolumeRole,
  top = SB_CLOUD_RUN_DIR,
): string {
  return vmSecretsCommand("write", role, top);
}

/** The exit code of a command from withVmSecretsCommand when the secrets
 * couldn't be written (sb-cloud itself exits 0-5). */
export const VM_SECRETS_FAILED_EXIT = 97;

/** The secrets are (re)written, verified, then `command` runs, in ONE
 * shell on the VM (stdin: vmSecretsInput, consumed by the writer). On a
 * systemd VM, logind (RemoveIPC=yes, the default) deletes the user's files
 * in /dev/shm a few seconds after the user's last session ends, and every
 * worker command is a session of its own: secrets written by an earlier
 * command may be gone by the time sb-cloud runs. Written in the same
 * session as sb-cloud, they are there while it runs. If writing fails,
 * the command exits VM_SECRETS_FAILED_EXIT with the writer's JSON line as
 * its stdout, and `command` does not run. */
export function withVmSecretsCommand(
  role: CloudVolumeRole,
  command: string,
  top = SB_CLOUD_RUN_DIR,
): string {
  return `${writeVmSecretsCommand(role, top)} || exit ${VM_SECRETS_FAILED_EXIT}; ${command}`;
}

/** The command that removes a role's secrets (at stop, before the server
 * is deleted). Missing secrets are not an error. */
export function removeVmSecretsCommand(
  role: CloudVolumeRole,
  top = SB_CLOUD_RUN_DIR,
): string {
  return vmSecretsCommand("remove", role, top);
}

function vmSecretsCommand(
  action: "write" | "remove",
  role: CloudVolumeRole,
  top: string,
): string {
  if (!ROLES.includes(role)) throw new Error("invalid role");
  return [
    "python3",
    "-I",
    "-c",
    shellQuote(VM_SECRETS_PROGRAM),
    action,
    shellQuote(top),
    role,
  ].join(" ");
}

/** The stdin for writeVmSecretsCommand. */
/** The content of sb-cloud's SBCLOUD_CREDS file (key=value lines). */
export function sbCloudCredsFile({
  account_id,
  credentials,
}: {
  account_id: string;
  credentials: {
    access_key_id: string;
    secret_access_key: string;
    session_token: string;
    /** the credential's S3 endpoint (the storage gateway's); default R2's */
    endpoint?: string;
  };
}): string {
  // (a credential that names its endpoint is used only with it: an empty or
  //  non-https one is an error, never a quiet fall back to R2's)
  if (
    credentials.endpoint !== undefined &&
    !/^https:\/\/[^/\s]+(\/\S*)?$/.test(credentials.endpoint)
  ) {
    throw new Error("the credential's S3 endpoint isn't https");
  }
  return [
    `access_key_id=${credentials.access_key_id}`,
    `secret_access_key=${credentials.secret_access_key}`,
    // (a gateway credential has no session token)
    ...(credentials.session_token
      ? [`session_token=${credentials.session_token}`]
      : []),
    `s3_endpoint=${credentials.endpoint ?? `https://${account_id}.r2.cloudflarestorage.com`}`,
    "",
  ].join("\n");
}

export function vmSecretsInput({
  account_id,
  credentials,
  password,
}: {
  account_id: string;
  credentials: {
    access_key_id: string;
    secret_access_key: string;
    session_token: string;
    endpoint?: string;
  };
  password?: string;
}): string {
  const creds = sbCloudCredsFile({ account_id, credentials });
  return JSON.stringify(password == null ? { creds } : { creds, password });
}

/** Read the program's one JSON line. */
export function parseVmSecretsResult(stdout: string): {
  ok: boolean;
  error?: string;
} {
  const line = stdout.trim().split("\n").pop() ?? "";
  try {
    const r = JSON.parse(line);
    return { ok: r?.ok === true, error: r?.error };
  } catch {
    return { ok: false, error: "no result from the secrets writer" };
  }
}
