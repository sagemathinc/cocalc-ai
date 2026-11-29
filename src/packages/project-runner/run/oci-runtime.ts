/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/*
The OCI runtime on a separate host: one pinned binary, checked before every
project start and bound to the container after it.

- P (OCI_RUNTIME_PATH) is a code constant: no setting, env value or hub
  value selects it. D is crun's pinned digest for this arch
  (@cocalc/backend/podman/container-runtime-pins.json). Bootstrap installs P
  as a root-owned copy of the bundled crun.
- Before a start (and at daemon startup), P must be: an absolute path with
  no symlink anywhere on it; a regular file owned by root with no group or
  other write bit; every ancestor a root-owned directory with no group or
  other write bit; not writable by this process's real uid (access(2), no
  AT_EACCESS: a file capability can't mask a writable path); and its content
  digest D, read through an O_NOFOLLOW fd. The (dev, inode, size, mtime,
  ctime) of the last verified read is kept: a start re-stats, and re-hashes
  only when one of them changed.
- The launch gate passes "--runtime P" in the project policy; the podman
  wrappers refuse a create without exactly that.
- After a start, conmon (the container's monitor, the init's kernel parent)
  must have been told to run exactly P, and P must still be the verified
  file. Both pids are bound by their start times across the reads. What this
  proves, and what it does not: conmon's "-r P" is the path Podman passed,
  not a record of crun's execution; a root-level swap of P between the check
  and the exec, put back before the re-stat, is outside the boundary (root
  and the host services are trusted).
- A mismatch (or a post-start check that stays unknown) stops that
  container without running any runtime: SIGKILL to conmon first (so its
  exit command, Podman's cleanup through the runtime, never runs), then to
  the init, each through a pidfd bound by its start time. The host then
  refuses further starts until the daemon restarts with a verified runtime;
  removing the container's record is an operator step.

Keep-id hosts only report what podmanRuntimeArgs() picks; nothing changes
there.
*/

import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { access, lstat, open, readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import getLogger from "@cocalc/backend/logger";
import {
  PodmanLaunchRefused,
  setPodmanPinnedRuntime,
  setPodmanQuarantine,
} from "@cocalc/backend/podman/launch-policy";
import { pinnedCrunSha256 } from "@cocalc/backend/podman/container-runtime-pins";
import { checkProjectExec, type ProjectExecCheck } from "./project-exec-gate";

const logger = getLogger("project-runner:oci-runtime");

/** The one runtime a separate host runs (installed by bootstrap, root-owned).
 * Its basename must be "crun": Podman decides what a runtime supports (such
 * as --cgroups=disabled) by its name. */
export const OCI_RUNTIME_PATH = "/usr/local/libexec/cocalc/crun";

export const DEFAULT_CONTAINER_RUNTIME_CURRENT =
  "/opt/cocalc/container-runtime/current";

export type OciRuntimeReason =
  | "runtime-missing"
  | "runtime-symlink"
  | "runtime-not-regular"
  | "runtime-owner"
  | "runtime-mode"
  | "runtime-ancestor"
  | "runtime-writable"
  | "runtime-writable-unknown"
  | "runtime-digest"
  | "runtime-override"
  | "runtime-by-name"
  | "runtime-mismatch"
  | "runtime-quarantine-unreadable"
  | "hold-not-persisted"
  | "unpinned-containers"
  | "unknown-containers"
  | "stale-unknown"
  | "project-exec-stale"
  | "mode-invalid";

export const OCI_RUNTIME_UNAVAILABLE =
  "This host can't start projects right now. Please try again later or contact support.";

export class OciRuntimeUnavailableError extends PodmanLaunchRefused {
  readonly reasons: OciRuntimeReason[];
  constructor(reasons: OciRuntimeReason[]) {
    super(reasons.join(","), OCI_RUNTIME_UNAVAILABLE);
    this.name = "OciRuntimeUnavailableError";
    this.reasons = reasons;
  }
}

/** The identity of a verified read: a change of any of these re-hashes. */
export interface FileIdentity {
  dev: string;
  ino: string;
  size: string;
  mtime: string;
  ctime: string;
}

export interface PathFacts {
  type: "file" | "dir" | "symlink" | "other";
  uid: number;
  mode: number;
  identity: FileIdentity;
}

/** What an access(W_OK) error says: only EACCES, EPERM and EROFS prove the
 * path unwritable; any other error (EIO, ENOENT racing a swap, ...) is
 * unknown, and refuses. */
export function accessErrorWritable(err: unknown): false | "unknown" {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === "EACCES" || code === "EPERM" || code === "EROFS"
    ? false
    : "unknown";
}

/** What the check reads from the filesystem (replaced in tests). */
function addWritable(
  reasons: Set<OciRuntimeReason>,
  writable: boolean | "unknown",
) {
  if (writable === true) reasons.add("runtime-writable");
  else if (writable === "unknown") reasons.add("runtime-writable-unknown");
}

export interface RuntimeFileDeps {
  /** lstat: never follows a symlink; undefined if it doesn't exist */
  lstat(path: string): Promise<PathFacts | undefined>;
  /** access(path, W_OK) for this process's real uid and gid: "unknown"
   * when its error doesn't prove the path unwritable */
  writable(path: string): Promise<boolean | "unknown">;
  /** sha256 of the file, read through an O_RDONLY|O_NOFOLLOW fd, with the
   * identity from fstat on that same fd */
  hash(path: string): Promise<{ sha256: string; identity: FileIdentity }>;
}

function identityOf(st: {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}): FileIdentity {
  return {
    dev: `${st.dev}`,
    ino: `${st.ino}`,
    size: `${st.size}`,
    mtime: `${st.mtimeNs}`,
    ctime: `${st.ctimeNs}`,
  };
}

export const REAL_RUNTIME_FILE_DEPS: RuntimeFileDeps = {
  async lstat(path) {
    try {
      const st = await lstat(path, { bigint: true });
      return {
        type: st.isSymbolicLink()
          ? "symlink"
          : st.isFile()
            ? "file"
            : st.isDirectory()
              ? "dir"
              : "other",
        uid: Number(st.uid),
        mode: Number(st.mode),
        identity: identityOf(st),
      };
    } catch (err) {
      if ((err as { code?: string })?.code === "ENOENT") return undefined;
      throw err;
    }
  },
  async writable(path) {
    // fs.access is access(2) (libuv), the real uid's view: never faccessat
    // with AT_EACCESS, and never computed from mode bits. The daemon runs AS
    // the runtime uid, so this is that uid's answer; as root it would say
    // nothing about the runtime uid, so it is unknown (and refuses).
    if (process.getuid?.() === 0) return "unknown";
    try {
      await access(path, fsConstants.W_OK);
      return true;
    } catch (err) {
      return accessErrorWritable(err);
    }
  },
  async hash(path) {
    const fh = await open(
      path,
      fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NOCTTY,
    );
    try {
      const st = await fh.stat({ bigint: true });
      if (!st.isFile()) throw new Error("not a regular file");
      const hash = createHash("sha256");
      for await (const chunk of fh.createReadStream({ autoClose: false }))
        hash.update(chunk);
      return { sha256: hash.digest("hex"), identity: identityOf(st) };
    } finally {
      await fh.close();
    }
  },
};

function sameIdentity(a?: FileIdentity, b?: FileIdentity): boolean {
  return (
    a != null &&
    b != null &&
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtime === b.mtime &&
    a.ctime === b.ctime
  );
}

/** Every ancestor directory of an absolute, normalised path, from "/". */
function ancestors(path: string): string[] {
  const out: string[] = [];
  for (let dir = dirname(path); ; dir = dirname(dir)) {
    out.unshift(dir);
    if (dir === "/") break;
  }
  return out;
}

export interface RuntimeFileCheck {
  verified: boolean;
  reasons: OciRuntimeReason[];
  identity?: FileIdentity;
  hashed: boolean;
}

/**
 * Check P's identity (section 2 (a)-(f)). All reasons found are returned,
 * sorted; hashing happens only when everything else passed and the identity
 * differs from the last verified one.
 */
export async function checkRuntimeFile({
  path = OCI_RUNTIME_PATH,
  expectedSha256 = pinnedCrunSha256(),
  lastVerified,
  deps = REAL_RUNTIME_FILE_DEPS,
}: {
  path?: string;
  expectedSha256?: string;
  lastVerified?: FileIdentity;
  deps?: RuntimeFileDeps;
} = {}): Promise<RuntimeFileCheck> {
  const reasons = new Set<OciRuntimeReason>();
  if (!path.startsWith("/") || path !== normalizePath(path)) {
    return { verified: false, reasons: ["runtime-by-name"], hashed: false };
  }
  for (const dir of ancestors(path)) {
    const facts = await deps.lstat(dir);
    if (facts == null) {
      reasons.add("runtime-missing");
      break;
    }
    if (facts.type === "symlink") reasons.add("runtime-symlink");
    else if (facts.type !== "dir") reasons.add("runtime-ancestor");
    else if (facts.uid !== 0 || (facts.mode & 0o022) !== 0)
      reasons.add("runtime-ancestor");
    addWritable(reasons, await deps.writable(dir));
  }
  let identity: FileIdentity | undefined;
  if (!reasons.has("runtime-missing")) {
    const facts = await deps.lstat(path);
    if (facts == null) reasons.add("runtime-missing");
    else {
      identity = facts.identity;
      if (facts.type === "symlink") reasons.add("runtime-symlink");
      else if (facts.type !== "file") reasons.add("runtime-not-regular");
      else {
        if (facts.uid !== 0) reasons.add("runtime-owner");
        if ((facts.mode & 0o022) !== 0) reasons.add("runtime-mode");
      }
      addWritable(reasons, await deps.writable(path));
    }
  }
  let hashed = false;
  if (reasons.size === 0 && !sameIdentity(identity, lastVerified)) {
    hashed = true;
    const read = await deps.hash(path).catch(() => undefined);
    if (
      read == null ||
      expectedSha256 == null ||
      read.sha256 !== expectedSha256 ||
      !sameIdentity(read.identity, identity)
    )
      reasons.add("runtime-digest");
    else identity = read.identity;
  }
  const sorted = [...reasons].sort();
  return {
    verified: sorted.length === 0,
    reasons: sorted,
    ...(identity ? { identity } : {}),
    hashed,
  };
}

function normalizePath(path: string): string {
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return `/${parts.join("/")}`;
}

/** A separate host takes no runtime override (P is a code constant). */
export function runtimeOverrideReason(
  env: NodeJS.ProcessEnv = process.env,
): "runtime-override" | undefined {
  const runtime = env.COCALC_PODMAN_RUNTIME;
  const current = env.COCALC_CONTAINER_RUNTIME_CURRENT;
  if (runtime != null && runtime !== "" && runtime !== OCI_RUNTIME_PATH)
    return "runtime-override";
  if (
    current != null &&
    current !== "" &&
    current !== DEFAULT_CONTAINER_RUNTIME_CURRENT
  )
    return "runtime-override";
  return undefined;
}

// ---------------------------------------------------------------------------
// conmon's argv

// conmon's options, from its source at the version the runtime bundle pins
// (containers/conmon v2.2.1, src/cli.c, opt_entries): long name, short
// letter, and whether it takes a value. A test fails when the bundle's
// conmon version changes, so this table is redone with it.
export const CONMON_OPTIONS_VERSION = "2.2.1";
const CONMON_OPTIONS: [long: string, short: string | null, value: boolean][] = [
  ["api-version", null, false],
  ["bundle", "b", true],
  ["cid", "c", true],
  ["conmon-pidfile", "P", true],
  ["container-pidfile", "p", true],
  ["cuuid", "u", true],
  ["exec", "e", false],
  ["exec-attach", null, false],
  ["exec-process-spec", null, true],
  ["exit-command", null, true],
  ["exit-command-arg", null, true],
  ["exit-delay", null, true],
  ["exit-dir", null, true],
  ["leave-stdin-open", null, false],
  ["log-level", null, true],
  ["log-path", "l", true],
  ["log-size-max", null, true],
  ["log-global-size-max", null, true],
  ["log-tag", null, true],
  ["log-label", null, true],
  ["no-container-partial-message", null, false],
  ["name", "n", true],
  ["no-new-keyring", null, false],
  ["no-pivot", null, false],
  ["no-sync-log", null, false],
  ["persist-dir", "0", true],
  ["pidfile", null, true],
  ["replace-listen-pid", null, false],
  ["restore", null, true],
  ["restore-arg", null, true],
  ["runtime", "r", true],
  ["runtime-arg", null, true],
  ["runtime-opt", null, true],
  ["sdnotify-socket", null, true],
  ["socket-dir-path", null, true],
  ["stdin", "i", false],
  ["sync", null, false],
  ["syslog", null, false],
  ["systemd-cgroup", "s", false],
  ["terminal", "t", false],
  ["timeout", "T", true],
  ["version", null, false],
  ["full-attach", null, false],
  ["seccomp-notify-socket", null, true],
  ["seccomp-notify-plugins", null, true],
  ["log-rotate", null, false],
  ["log-max-files", null, true],
  ["log-allowlist-dir", null, true],
];
const BY_LONG = new Map(CONMON_OPTIONS.map((o) => [o[0], o]));
const BY_SHORT = new Map(
  CONMON_OPTIONS.filter((o) => o[1] != null).map((o) => [o[1]!, o]),
);

export interface ConmonArgv {
  // the values of -r/--runtime at option positions
  runtimes: string[];
  // the values of -n/--name
  names: string[];
  // Podman's cleanup command (the --exit-command-arg values, in order)
  exitArgs: string[];
  // set when the argv can't be read with conmon's table: nothing here is
  // trusted then
  unknown?: string;
}

/** conmon's argv (without argv[0]), read with conmon's own option table. */
export function parseConmonArgv(argv: readonly string[]): ConmonArgv {
  const out: ConmonArgv = { runtimes: [], names: [], exitArgs: [] };
  const fail = (why: string) => ({ ...out, unknown: why });
  // the index of the --api-version option just read (not a value), and how
  // many there were
  let apiVersionAt = -1;
  let apiVersions = 0;
  for (let i = 0; i < argv.length; i++) {
    const word = argv[i];
    let option: (typeof CONMON_OPTIONS)[number] | undefined;
    let attached: string | undefined;
    if (word === "--") return fail("end-of-options");
    if (word.startsWith("--")) {
      const eq = word.indexOf("=");
      option = BY_LONG.get(eq > 0 ? word.slice(2, eq) : word.slice(2));
      if (eq > 0) attached = word.slice(eq + 1);
    } else if (word.startsWith("-") && word.length === 2) {
      option = BY_SHORT.get(word[1]);
    } else if (word.startsWith("-")) {
      // an attached short value (-rP, -r=P) or a cluster: not how Podman
      // writes it
      return fail(`option:${word.slice(0, 3)}`);
    } else {
      // Podman passes "--api-version 1", but conmon's api-version takes no
      // value: that "1" is a stray word conmon ignores. Only "1", only right
      // after the option itself (not after a value that reads the same).
      if (word === "1" && apiVersionAt >= 0 && apiVersionAt === i - 1) continue;
      return fail("positional");
    }
    if (option == null) return fail(`option:${word.slice(0, 32)}`);
    const [long, , takesValue] = option;
    if (!takesValue) {
      if (attached != null) return fail(`value:${long}`);
      if (long === "api-version") {
        if (++apiVersions > 1) return fail("duplicate:api-version");
        apiVersionAt = i;
      }
      continue;
    }
    let value = attached;
    if (value == null) {
      if (i + 1 >= argv.length) return fail(`missing:${long}`);
      value = argv[++i];
    }
    if (long === "runtime") out.runtimes.push(value);
    else if (long === "name") out.names.push(value);
    else if (long === "exit-command-arg") out.exitArgs.push(value);
  }
  return out;
}

/**
 * The runtime Podman's cleanup command would use: exactly one "--runtime"
 * followed by the expected path. "--runtime=..." there is unknown.
 */
export function exitCommandRuntime(
  exitArgs: readonly string[],
  path: string,
): "ok" | "mismatch" | "unknown" {
  let count = 0;
  for (let i = 0; i < exitArgs.length; i++) {
    const a = exitArgs[i];
    if (a.startsWith("--runtime=")) return "unknown";
    if (a !== "--runtime") continue;
    count++;
    if (exitArgs[i + 1] !== path) return "mismatch";
  }
  return count === 1 ? "ok" : "mismatch";
}

/**
 * conmon's argv against the expected runtime and container name: the one
 * reading used by the post-start check (and anything that counts).
 */
export function judgeConmonArgv(
  argv: readonly string[],
  { path, name }: { path: string; name: string },
): { matched: true | false | "unknown"; reason?: string; runtime?: string } {
  const parsed = parseConmonArgv(argv);
  if (parsed.unknown != null)
    return { matched: "unknown", reason: `conmon-argv:${parsed.unknown}` };
  const runtime = parsed.runtimes.length === 1 ? parsed.runtimes[0] : undefined;
  if (parsed.names.length !== 1 || parsed.names[0] !== name)
    return { matched: "unknown", reason: "conmon-name" };
  if (parsed.runtimes.length !== 1)
    return { matched: false, reason: "conmon-runtime-count" };
  // the full path, never the basename
  if (runtime !== path)
    return { matched: false, reason: "conmon-runtime", runtime };
  const cleanup = exitCommandRuntime(parsed.exitArgs, path);
  if (cleanup === "unknown")
    return { matched: "unknown", reason: "cleanup-runtime-syntax", runtime };
  if (cleanup === "mismatch")
    return { matched: false, reason: "cleanup-runtime", runtime };
  return { matched: true, runtime };
}

// ---------------------------------------------------------------------------
// /proc

export interface ProcSnapshot {
  pid: number;
  ppid: number;
  uid: number;
  state: string;
  starttime: string;
  cmdline: string[];
}

/** Field 22 of /proc/PID/stat, and the state (field 3). */
export function parseProcStat(
  stat: string,
): { state: string; starttime: string } | undefined {
  const close = stat.lastIndexOf(")");
  if (close < 0) return undefined;
  const fields = stat.slice(close + 2).split(" ");
  if (fields.length < 20) return undefined;
  return { state: fields[0], starttime: fields[19] };
}

/** True only when /proc has no entry for the pid (ENOENT); any other error,
 * or an entry, is false: not evidence that the process is gone. */
export async function procAbsent(
  pid: number,
  procRoot = "/proc",
): Promise<boolean> {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    await lstat(`${procRoot}/${pid}`);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "ENOENT";
  }
}

export async function readProcSnapshot(
  pid: number,
  procRoot = "/proc",
): Promise<ProcSnapshot | undefined> {
  try {
    const dir = `${procRoot}/${pid}`;
    const before = parseProcStat(await readFile(`${dir}/stat`, "utf8"));
    const status = await readFile(`${dir}/status`, "utf8");
    const cmdline = (await readFile(`${dir}/cmdline`, "utf8"))
      .split("\0")
      .filter((x, i, all) => x !== "" || i < all.length - 1);
    const after = parseProcStat(await readFile(`${dir}/stat`, "utf8"));
    if (before == null || after == null) return undefined;
    // a different process between the reads: not this one
    if (before.starttime !== after.starttime) return undefined;
    const ppid = Number(/^PPid:\s+(\d+)/m.exec(status)?.[1]);
    const uid = Number(/^Uid:\s+(\d+)/m.exec(status)?.[1]);
    if (!Number.isInteger(ppid) || !Number.isInteger(uid)) return undefined;
    return {
      pid,
      ppid,
      uid,
      state: after.state,
      starttime: after.starttime,
      cmdline,
    };
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// the post-start check

export interface LastStart {
  init_pid: number;
  init_starttime?: string;
  conmon_pid: number;
  conmon_starttime?: string;
  conmon_runtime_path?: string;
  matched: true | false | "unknown";
  reason?: string;
  tries: number;
  checked_at: string;
  inspect_oci_runtime?: string;
  container_stopped?: "yes" | "unknown" | "not needed";
}

export interface PostStartDeps {
  readProc(pid: number): Promise<ProcSnapshot | undefined>;
  // true only on positive evidence that the pid has no process (ENOENT);
  // false when it exists or can't be told
  procAbsent?(pid: number): Promise<boolean>;
  runtimeFile(): Promise<RuntimeFileCheck>;
  sleep(ms: number): Promise<void>;
  runtimeUid: number;
}

// tries, at 0, 0.5 s and 1.5 s: at most 2 s in all
const POST_START_DELAYS_MS = [0, 500, 1000];

/**
 * After a start: conmon (the init's parent, the runtime uid's) was told to
 * run exactly P, P is still the verified file, and both pids are the same
 * processes across the reads. A definite mismatch answers at once; an
 * unknown result is read again, up to 3 tries.
 */
export async function checkStartedRuntime({
  init_pid,
  conmon_pid,
  container_name,
  path = OCI_RUNTIME_PATH,
  inspect_oci_runtime,
  deps,
  now = () => new Date(),
}: {
  init_pid: number;
  conmon_pid: number;
  // the container's name, which conmon's -n must be
  container_name: string;
  path?: string;
  inspect_oci_runtime?: string;
  deps: PostStartDeps;
  now?: () => Date;
}): Promise<LastStart> {
  let last: LastStart | undefined;
  // the start times first seen bind the pids across every try: a later try
  // that sees another start time is looking at another process
  let boundInit: string | undefined;
  let boundConmon: string | undefined;
  for (let i = 0; i < POST_START_DELAYS_MS.length; i++) {
    if (POST_START_DELAYS_MS[i] > 0) await deps.sleep(POST_START_DELAYS_MS[i]);
    const result = await checkOnce();
    last = { ...result, tries: i + 1 };
    if (result.matched !== "unknown") return last;
  }
  return last!;

  async function checkOnce(): Promise<Omit<LastStart, "tries">> {
    const base = {
      init_pid,
      conmon_pid,
      checked_at: now().toISOString(),
      ...(inspect_oci_runtime ? { inspect_oci_runtime } : {}),
    };
    const unknown = (reason: string, extra = {}) => ({
      ...base,
      ...extra,
      matched: "unknown" as const,
      reason,
    });
    const init1 = await deps.readProc(init_pid);
    const conmon = await deps.readProc(conmon_pid);
    const init2 = await deps.readProc(init_pid);
    if (init1 == null || init2 == null) return unknown("init-unreadable");
    boundInit ??= init1.starttime;
    if (init1.starttime !== init2.starttime || init1.starttime !== boundInit)
      return unknown("init-reused", { init_starttime: boundInit });
    const bound = {
      init_starttime: init1.starttime,
      ...(conmon ? { conmon_starttime: conmon.starttime } : {}),
    };
    if (conmon == null) return unknown("conmon-unreadable", bound);
    boundConmon ??= conmon.starttime;
    if (conmon.starttime !== boundConmon)
      return unknown("conmon-reused", {
        ...bound,
        conmon_starttime: boundConmon,
      });
    if (init1.ppid !== conmon_pid) return unknown("init-parent", bound);
    if (conmon.uid !== deps.runtimeUid) return unknown("conmon-owner", bound);
    const conmon2 = await deps.readProc(conmon_pid);
    if (conmon2 == null || conmon2.starttime !== conmon.starttime)
      return unknown("conmon-reused", bound);
    const judged = judgeConmonArgv(conmon.cmdline.slice(1), {
      path,
      name: container_name,
    });
    const withPath = {
      ...base,
      ...bound,
      ...(judged.runtime ? { conmon_runtime_path: judged.runtime } : {}),
    };
    if (judged.matched === "unknown")
      return { ...withPath, matched: "unknown", reason: judged.reason };
    if (judged.matched === false)
      return { ...withPath, matched: false, reason: judged.reason };
    // and P is still the verified file (re-hashed if its identity changed)
    const file = await deps.runtimeFile();
    if (!file.verified)
      return { ...withPath, matched: false, reason: file.reasons.join(",") };
    return { ...withPath, matched: true };
  }
}

// ---------------------------------------------------------------------------
// the stop on a mismatch

/**
 * SIGKILL a process through a pidfd, only if it is still the process with
 * that start time, then wait (poll on the pidfd, 2 s) for it to exit. Runs
 * as the runtime user (python3: Node has no pidfd API). Exit status: 0
 * killed and exited; 3 already gone (or a zombie); 4 another process has
 * that pid now (not signalled); 5 error or timeout. Only a start-time match
 * is ever signalled, and nothing is waited for with waitpid.
 */
export const PIDFD_KILL_SCRIPT = `
import os, select, signal, sys
def fail(code):
    sys.exit(code)
args = sys.argv[1:]
if len(args) != 2 or not all(a.isdigit() and a.isascii() for a in args):
    fail(5)
pid, want = int(args[0]), args[1]
def stat():
    try:
        with open("/proc/%d/stat" % pid, "rb") as f:
            s = f.read().decode("ascii", "replace")
    except FileNotFoundError:
        return None
    # comm (in parentheses) can hold spaces and parentheses: split after the last ")"
    f = s[s.rindex(")") + 2:].split(" ")
    return f[0], f[19]
try:
    fd = os.pidfd_open(pid)
except ProcessLookupError:
    fail(3)
except OSError:
    fail(5)
s = stat()
if s is None:
    fail(3)
if s[1] != want:
    fail(4)
if s[0] in ("Z", "X"):
    fail(3)
try:
    signal.pidfd_send_signal(fd, signal.SIGKILL)
except ProcessLookupError:
    fail(3)
except OSError:
    fail(5)
p = select.poll()
p.register(fd, select.POLLIN)
if not p.poll(2000):
    fail(5)
sys.exit(0)
`;

export type KillResult = "killed" | "gone" | "reused" | "unknown";

export async function pidfdKill(
  pid: number,
  starttime: string,
): Promise<KillResult> {
  if (!Number.isInteger(pid) || pid <= 1 || !/^\d+$/.test(starttime))
    return "unknown";
  const code = await new Promise<number | null>((resolve) => {
    // as the daemon itself (the runtime user), with nothing inherited
    const child = spawn(
      "/usr/bin/python3",
      ["-I", "-c", PIDFD_KILL_SCRIPT, `${pid}`, starttime],
      { stdio: "ignore", env: {}, cwd: "/" },
    );
    child.on("error", () => resolve(null));
    child.on("close", (status) => resolve(status));
  });
  return code === 0
    ? "killed"
    : code === 3
      ? "gone"
      : code === 4
        ? "reused"
        : "unknown";
}

/**
 * Stop a container started with an unexpected runtime, without running any
 * runtime or podman: conmon first, then the init, each bound by its start
 * time. "yes" when both are gone; "unknown" when a pid was reused (nothing is
 * signalled for it) or a kill couldn't be confirmed.
 */
export async function stopMismatchedContainer(
  start: Pick<
    LastStart,
    "init_pid" | "init_starttime" | "conmon_pid" | "conmon_starttime"
  >,
  kill: (pid: number, starttime: string) => Promise<KillResult> = pidfdKill,
): Promise<"yes" | "unknown"> {
  if (start.conmon_starttime == null || start.init_starttime == null)
    return "unknown";
  const conmon = await kill(start.conmon_pid, start.conmon_starttime);
  // a reused conmon pid: signal nothing at all
  if (conmon === "reused" || conmon === "unknown") return "unknown";
  const init = await kill(start.init_pid, start.init_starttime);
  if (init === "reused" || init === "unknown") return "unknown";
  return "yes";
}

// ---------------------------------------------------------------------------
// the host's state, for the gate and the heartbeat

export interface OciRuntimePreflight {
  status: "verified" | "refused" | "unverified";
  reasons?: OciRuntimeReason[];
  checked_at: string;
  identity?: FileIdentity;
}

export interface OciRuntimeReport {
  mode: "keep-id" | "separate" | "invalid";
  expected: { path: string; sha256: string | null } | null;
  preflight: OciRuntimePreflight | null;
  last_start: LastStart | null;
  keepid_observed?: string;
  // projects whose container is quarantined after a mismatch
  quarantined?: string[];
  // holds whose sentinel couldn't be written yet (the host is refused)
  hold_not_persisted?: string[];
  // running project containers shown not to run P, that could not be judged
  // (also before a scan has completed), and unknown for many evaluations in a
  // row: the host is not separate while any is reported
  unpinned_containers?: number;
  unknown_containers?: number;
  stale_unknown_containers?: number;
  // containers the startup scan stopped (their podman record is left for
  // the operator's `podman rm`, as after a mismatch)
  unpinned_stopped?: string[];
  // the operator's project-exec helper (project-exec-gate.ts): refuses on a
  // separate host when stale, reported only on keep-id
  project_exec?: { status: "ok" } | { status: "stale"; reason: string };
}

let projectExecChecker: (
  mode: "keep-id" | "separate" | "invalid",
) => Promise<ProjectExecCheck> = (mode) =>
  checkProjectExec({ effectiveMode: mode });

/** Replace the project-exec check (tests). */
export function setProjectExecChecker(
  check: (
    mode: "keep-id" | "separate" | "invalid",
  ) => Promise<ProjectExecCheck>,
): void {
  projectExecChecker = check;
}

async function projectExecReport(
  mode: "keep-id" | "separate" | "invalid",
): Promise<NonNullable<OciRuntimeReport["project_exec"]>> {
  const check = await projectExecChecker(mode).catch(
    (): ProjectExecCheck => ({ ok: false, reason: "record-unsafe" }),
  );
  return check.ok
    ? { status: "ok" }
    : { status: "stale", reason: check.reason };
}

let state: OciRuntimeReport | null = null;
let verifiedIdentity: FileIdentity | undefined;
let lastLogged: string | undefined;

export function ociRuntimeReport(): OciRuntimeReport | null {
  return state;
}

/**
 * The report as one heartbeat sends it, stamped with that heartbeat's time
 * (reported_at; the caller passes the same time as runtime_uid_mode's, so the
 * two are bound to one report). The hub merges heartbeat metadata, so a
 * stored report that no new heartbeat refreshed keeps an old reported_at.
 * preflight.checked_at is the evaluation time, not freshness. Null until the
 * first evaluation.
 */
export function ociRuntimeHeartbeat(
  now = new Date(),
): (OciRuntimeReport & { reported_at: string }) | null {
  return state == null ? null : { ...state, reported_at: now.toISOString() };
}

// ---------------------------------------------------------------------------
// the quarantine
//
// A container stopped after a mismatch stays quarantined across daemon
// restarts (a restart doesn't fix the runtime): one sentinel file per
// project in the daemon's private state directory, written before the stop.
// While any is there, the host refuses starts and the podman gate
// (backend/podman/launch-policy.ts) refuses every podman call except ps,
// inspect and logs, host-wide: podman stop, rm, start, --latest, an id, a
// prune or system migrate could all run the runtime Podman recorded for
// that container. The operator recovery removes the sentinel. The daemon
// reads the directory at load (before any cleanup can run), at every
// evaluation and before each start.
//
// UNKNOWN is the same refusal, for every project: the directory can't be
// read, isn't the daemon's private directory, holds anything but valid
// sentinels (a leftover temp file included), or can't be written (a probe
// at each load). A sentinel whose write failed ("hold-not-persisted") is
// held in memory and retried about every 30 s and at each evaluation; only
// a durable write clears it, never a successful listing.
//
// The store is created at the daemon's first start, with a marker beside it
// in the data directory: a missing store with the marker present is UNKNOWN
// (it was deleted, perhaps with holds), never a fresh host. A crash during
// that first start can leave the (empty) store without its marker, which is
// UNKNOWN too: the operator checks that the store holds no sentinels, then
// creates the marker (the daemon's own, 0600) or removes the empty store.
//
// Residual: the store and its marker belong to the daemon's uid, which is
// the runtime uid, so a compromise of that uid can remove both (and so the
// holds). Root-owned persistence would need a root helper, which this
// doesn't add. Deleting both the store and its marker while keeping (or
// recreating) the data directory looks like a first start, which is that
// same residual; deleting the whole data directory is caught by the root
// marker.
//
// Residual: if that write failed and the filesystem is healthy again by the
// next daemon restart, before any retry succeeded, that one hold is lost.
// The container is already stopped; the next start re-runs the preflight
// and the post-start check; and the operator recovery must look for the
// hold-not-persisted alert before clearing anything.

export interface QuarantineEntry {
  project_id: string;
  container: string;
  quarantined_at: string;
  reason: string;
  init_pid?: number;
  init_starttime?: string;
  conmon_pid?: number;
  conmon_starttime?: string;
  container_stopped?: "yes" | "unknown";
}

export interface QuarantineStore {
  // every entry; throws when the directory isn't exactly valid sentinels
  list(): QuarantineEntry[];
  // write (or replace) one entry durably
  put(entry: QuarantineEntry): void;
  // creates the store on a fresh host; throws when it can't be used
  // (missing after it was created, or not writable)
  probe(): void;
}

const PROJECT_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DECIMAL = /^[0-9]{1,20}$/;
const TOKEN = /^[a-z0-9][a-z0-9:._-]{0,63}$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const ENTRY_KEYS = new Set([
  "project_id",
  "container",
  "quarantined_at",
  "reason",
  "init_pid",
  "init_starttime",
  "conmon_pid",
  "conmon_starttime",
  "container_stopped",
]);

/** A sentinel exactly as the daemon writes it, for that file name. */
export function validQuarantineEntry(raw: unknown, id: string): boolean {
  if (raw == null || typeof raw !== "object" || Array.isArray(raw))
    return false;
  const e = raw as Record<string, unknown>;
  if (Object.keys(e).some((k) => !ENTRY_KEYS.has(k))) return false;
  const pid = (v: unknown) =>
    v === undefined || (Number.isSafeInteger(v) && (v as number) > 0);
  const decimal = (v: unknown) =>
    v === undefined || (typeof v === "string" && DECIMAL.test(v));
  return (
    PROJECT_ID.test(id) &&
    e.project_id === id &&
    e.container === `project-${id}` &&
    typeof e.quarantined_at === "string" &&
    ISO_TIME.test(e.quarantined_at) &&
    Number.isFinite(Date.parse(e.quarantined_at)) &&
    typeof e.reason === "string" &&
    TOKEN.test(e.reason) &&
    pid(e.init_pid) &&
    pid(e.conmon_pid) &&
    decimal(e.init_starttime) &&
    decimal(e.conmon_starttime) &&
    (e.container_stopped === undefined ||
      e.container_stopped === "yes" ||
      e.container_stopped === "unknown")
  );
}

/** The daemon state directory (runtime-hardening.ts daemonStateDir). */
export function ociRuntimeQuarantineDir(env = process.env): string {
  return join(
    `${env.COCALC_DATA ?? env.DATA ?? "/mnt/cocalc/data"}`,
    "oci-runtime-quarantine",
  );
}

/** Written by bootstrap (root) beside P on a host configured for separate:
 * the daemon's data directory there is provisioned state, never optional. */
export const SEPARATE_UID_ROOT_MARKER = join(
  dirname(OCI_RUNTIME_PATH),
  ".separate-uid-installed",
);

type WriteFn = (
  fd: number,
  data: Buffer,
  offset: number,
  length: number,
) => number;

function writeAll(fd: number, text: string, write: WriteFn = writeSync): void {
  const data = Buffer.from(text);
  let off = 0;
  while (off < data.length) {
    const n = write(fd, data, off, data.length - off);
    if (n <= 0) throw new Error("short write");
    off += n;
  }
}

function fsyncPath(path: string): void {
  const fd = openSync(path, fsConstants.O_RDONLY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

const CREATE_NEW =
  fsConstants.O_WRONLY |
  fsConstants.O_CREAT |
  fsConstants.O_EXCL |
  fsConstants.O_NOFOLLOW;

export function fileQuarantineStore(
  dir = ociRuntimeQuarantineDir(),
  uid = process.getuid?.() ?? -1,
  rootMarker = SEPARATE_UID_ROOT_MARKER,
  // tests: the write(2) the store uses
  write: WriteFn = writeSync,
): QuarantineStore {
  // Created once, with a marker (0600) beside it in the data directory: a
  // store or marker missing while the other is there was deleted (perhaps
  // with holds in it) and is unknown, never a fresh host. On a separate-uid
  // host (bootstrap's root marker beside P) the data directory itself must
  // be there, the daemon's own and private (0700); it is never created
  // here. Elsewhere (dev, tests, keep-id hosts) a missing data directory
  // means nothing can be held, and a put fails (hold-not-persisted).
  const parent = dirname(dir);
  const marker = join(parent, `.${basename(dir)}.initialized`);
  const stat = (path: string) => {
    try {
      return lstatSync(path);
    } catch (err: any) {
      if (err?.code === "ENOENT") return undefined;
      throw err;
    }
  };
  // the store, the data directory and the marker: the daemon's own, private
  const ownDir = (path: string): boolean => {
    const st = stat(path);
    if (st == null) return false;
    if (!st.isDirectory() || st.uid !== uid || (st.mode & 0o077) !== 0)
      throw new Error(`${path} is not a private directory of the daemon`);
    return true;
  };
  const ownMarker = (): boolean => {
    const st = stat(marker);
    if (st == null) return false;
    if (!st.isFile() || st.uid !== uid || (st.mode & 0o777) !== 0o600)
      throw new Error(`${marker} is not the daemon's own 0600 file`);
    return true;
  };
  const separateHost = (): boolean => stat(rootMarker) != null;
  const missing = (what: string) =>
    new Error(`${what} is missing, but the store was created on this host`);
  // whether the store can be used; throws when it is unknown
  const ensureStore = (): boolean => {
    const separate = separateHost();
    if (!separate) {
      const st = stat(parent);
      if (st == null) return false;
      if (!st.isDirectory() || st.uid !== uid)
        throw new Error(`${parent} is not the daemon's own directory`);
    } else {
      // provisioned: there, the daemon's own directory (not a link), and no
      // group or other write. Not 0700: Podman relaxes it on a separate
      // start and bootstrap creates it 0755; the store inside is private.
      const st = stat(parent);
      if (st == null)
        throw new Error(`${parent} is missing on a separate-uid host`);
      if (!st.isDirectory() || st.uid !== uid || (st.mode & 0o022) !== 0)
        throw new Error(
          `${parent} is not the daemon's own directory without group/other write`,
        );
    }
    const hasDir = ownDir(dir);
    const hasMarker = ownMarker();
    if (hasDir !== hasMarker) throw missing(hasDir ? marker : dir);
    if (!hasDir) {
      // a fresh first start: both, then the data directory synced
      mkdirSync(dir, { mode: 0o700 });
      ownDir(dir);
      closeSync(openSync(marker, CREATE_NEW, 0o600));
      ownMarker();
      fsyncPath(parent);
    }
    return true;
  };
  return {
    list() {
      if (!ensureStore()) return [];
      const entries: QuarantineEntry[] = [];
      for (const name of readdirSync(dir)) {
        // a leftover temp file (a crash mid-write) is unknown too
        const id = name.endsWith(".json") ? name.slice(0, -5) : "";
        if (!PROJECT_ID.test(id)) throw new Error(`unexpected entry ${name}`);
        const fd = openSync(
          join(dir, name),
          fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW,
        );
        let entry: unknown;
        try {
          const st = fstatSync(fd);
          if (!st.isFile() || st.size > 4096)
            throw new Error(`entry ${name} is not a small regular file`);
          entry = JSON.parse(readFileSync(fd, "utf8"));
        } finally {
          closeSync(fd);
        }
        if (!validQuarantineEntry(entry, id))
          throw new Error(`bad entry ${name}`);
        entries.push(entry as QuarantineEntry);
      }
      return entries;
    },
    put(entry) {
      if (!validQuarantineEntry(entry, entry.project_id))
        throw new Error("not a valid quarantine entry");
      if (!ensureStore()) throw new Error(`no data directory for ${dir}`);
      const tmp = join(
        dir,
        `.${entry.project_id}.${process.pid}.${Date.now()}.tmp`,
      );
      const fd = openSync(tmp, CREATE_NEW, 0o600);
      try {
        // every byte, then synced: a short write is never renamed into place
        writeAll(fd, `${JSON.stringify(entry)}\n`, write);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(tmp, join(dir, `${entry.project_id}.json`));
      fsyncPath(dir);
    },
    probe() {
      if (!ensureStore()) return;
      // what a put needs: write, fsync the file, then the directory
      const tmp = join(dir, `.probe.${process.pid}.${Date.now()}.tmp`);
      const fd = openSync(tmp, CREATE_NEW, 0o600);
      try {
        try {
          writeAll(fd, "probe\n", write);
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
      } catch (err) {
        // a failed probe leaves nothing behind (a leftover would hold the
        // host unknown for good); a failed put's temp file stays, as the
        // signal it is
        try {
          unlinkSync(tmp);
          fsyncPath(dir);
        } catch {
          // the original error is the one that counts
        }
        throw err;
      }
      unlinkSync(tmp);
      fsyncPath(dir);
    },
  };
}

let quarantineStore: QuarantineStore = fileQuarantineStore();
// the durable holds, as last listed
let quarantine = new Map<string, QuarantineEntry>();
// holds whose write failed: never cleared by a listing, only by a durable
// write (retried) or the daemon's restart
const unpersisted = new Map<string, QuarantineEntry>();
let quarantineUnreadable = false;
let retryTimer: ReturnType<typeof setInterval> | undefined;
const RETRY_PUT_MS = 30_000;

function quarantineUnknown(): boolean {
  return quarantineUnreadable || unpersisted.size > 0;
}

function applyQuarantine(): void {
  setPodmanQuarantine(
    [...quarantine.values(), ...unpersisted.values()].map((e) => e.container),
    { unknown: quarantineUnknown() },
  );
}

/** Write the unpersisted holds again; true when none is left. */
function retryUnpersisted(): boolean {
  for (const [id, entry] of [...unpersisted]) {
    try {
      quarantineStore.put(entry);
      unpersisted.delete(id);
      quarantine.set(id, entry);
      logger.warn("oci-runtime: the quarantine sentinel is now written", {
        project_id: id,
      });
    } catch {
      // still not durable; tried again later
    }
  }
  if (unpersisted.size === 0 && retryTimer != null) {
    clearInterval(retryTimer);
    retryTimer = undefined;
  }
  return unpersisted.size === 0;
}

/** Re-read the quarantine and hand it to the podman gate. */
export function loadOciRuntimeQuarantine(): void {
  retryUnpersisted();
  try {
    quarantineStore.probe();
    quarantine = new Map(
      quarantineStore.list().map((e) => [e.project_id, e] as const),
    );
    quarantineUnreadable = false;
  } catch (err) {
    quarantineUnreadable = true;
    logger.error("oci-runtime: the quarantine directory can't be used", {
      err: `${err}`,
    });
  }
  applyQuarantine();
}

function quarantineProject(entry: QuarantineEntry): void {
  // held in memory first (and refused host-wide while not durable), then
  // written; the stop never waits on, or is skipped for, the write
  unpersisted.set(entry.project_id, entry);
  applyQuarantine();
  if (retryUnpersisted()) {
    applyQuarantine();
    return;
  }
  logger.error(
    "oci-runtime: CRITICAL: writing the quarantine sentinel failed; the host is refused (hold-not-persisted) until it is written",
    { project_id: entry.project_id },
  );
  if (retryTimer == null) {
    retryTimer = setInterval(() => {
      if (retryUnpersisted()) applyQuarantine();
    }, RETRY_PUT_MS);
    retryTimer.unref?.();
  }
}

/** The quarantine's reasons for refusing starts (none when clear). */
function quarantineReasons(): OciRuntimeReason[] {
  const reasons: OciRuntimeReason[] = [];
  if (quarantineUnreadable) reasons.push("runtime-quarantine-unreadable");
  if (unpersisted.size > 0) reasons.push("hold-not-persisted");
  if (quarantine.size > 0 || unpersisted.size > 0)
    reasons.push("runtime-mismatch");
  return reasons;
}

/** The report's quarantine fields: durable holds and, apart, the ones whose
 * write failed (never shown as durable). */
function quarantineReport(): {
  quarantined?: string[];
  hold_not_persisted?: string[];
} {
  return {
    ...(quarantine.size ? { quarantined: [...quarantine.keys()].sort() } : {}),
    ...(unpersisted.size
      ? { hold_not_persisted: [...unpersisted.keys()].sort() }
      : {}),
  };
}

/** Starts are refused while any container is quarantined (or unknown). */
export function ociRuntimeHeld(): boolean {
  return quarantine.size > 0 || quarantineUnknown();
}

/** Whether this project's container is quarantined (no podman call). */
export function ociRuntimeQuarantined(project_id: string): boolean {
  return (
    quarantineUnknown() ||
    quarantine.has(project_id) ||
    unpersisted.has(project_id)
  );
}

/** The durable holds (for the report). */
export function ociRuntimeQuarantine(): QuarantineEntry[] {
  return [...quarantine.values()];
}

/** Tests: use another store (and read it). */
export function setOciRuntimeQuarantineStore(store: QuarantineStore): void {
  quarantineStore = store;
  unpersisted.clear();
  if (retryTimer != null) clearInterval(retryTimer);
  retryTimer = undefined;
  loadOciRuntimeQuarantine();
}

/** Tests: run one retry now (as the timer would). */
export function retryOciRuntimeQuarantineNow(): void {
  if (retryUnpersisted()) applyQuarantine();
}

// before anything in this daemon can run podman on a project container
loadOciRuntimeQuarantine();
// A start or exec on a separate host runs with P too, so the cleanup command
// Podman hands conmon names P (the post-start check requires it).
setPodmanPinnedRuntime(
  process.env.COCALC_PROJECT_RUNTIME_UID_MODE === "separate"
    ? OCI_RUNTIME_PATH
    : undefined,
);

/** keep-id: record what podmanRuntimeArgs() picked for a start. */
export function noteKeepIdRuntime(args: readonly string[]): void {
  const observed = keepIdObserved(args);
  state = {
    mode: "keep-id",
    expected: null,
    preflight: null,
    last_start: state?.last_start ?? null,
    keepid_observed: observed,
  };
}

/** Forget everything (tests). */
export function resetOciRuntimeState(): void {
  state = null;
  verifiedIdentity = undefined;
  lastLogged = undefined;
  quarantine = new Map();
  unpersisted.clear();
  if (retryTimer != null) clearInterval(retryTimer);
  retryTimer = undefined;
  quarantineUnreadable = false;
  setPodmanQuarantine([]);
}

function logOnce(line: string, level: "info" | "error") {
  if (line === lastLogged) return;
  lastLogged = line;
  logger[level](line);
}

/** keep-id: what podmanRuntimeArgs() picked, for the report only. */
export function keepIdObserved(args: readonly string[]): string {
  if (args.length === 0) return "podman-default";
  const value = args[1] ?? "";
  return value.startsWith("/") ? value : `name:${value}`;
}

/**
 * Evaluate the runtime (at daemon startup, on each re-evaluation, and before
 * each separate start). Returns the refusal reasons, empty when verified.
 */
export async function evaluateOciRuntime({
  mode,
  keepIdArgs,
  env = process.env,
  deps = REAL_RUNTIME_FILE_DEPS,
  now = () => new Date(),
}: {
  mode: "keep-id" | "separate" | "invalid";
  keepIdArgs?: () => Promise<string[]>;
  env?: NodeJS.ProcessEnv;
  deps?: RuntimeFileDeps;
  now?: () => Date;
}): Promise<OciRuntimeReason[]> {
  const checked_at = now().toISOString();
  loadOciRuntimeQuarantine();
  if (mode !== "separate") {
    const observed =
      mode === "keep-id" && keepIdArgs
        ? keepIdObserved(await keepIdArgs())
        : undefined;
    // report only: a keep-id host's project-exec has no pin to carry
    const project_exec = await projectExecReport(mode);
    state = {
      mode,
      expected: null,
      preflight: null,
      last_start: state?.last_start ?? null,
      ...(observed ? { keepid_observed: observed } : {}),
      project_exec,
    };
    if (observed) logOnce(`oci-runtime: keep-id observed=${observed}`, "info");
    return mode === "invalid" ? ["mode-invalid"] : [];
  }
  const reasons: OciRuntimeReason[] = [];
  const override = runtimeOverrideReason(env);
  if (override) reasons.push(override);
  const file = await checkRuntimeFile({ lastVerified: verifiedIdentity, deps });
  reasons.push(...file.reasons);
  reasons.push(...quarantineReasons());
  reasons.push(...containerReasons());
  const project_exec = await projectExecReport(mode);
  if (project_exec.status !== "ok") reasons.push("project-exec-stale");
  const sorted = [...new Set(reasons)].sort();
  if (sorted.length === 0) verifiedIdentity = file.identity;
  state = {
    mode,
    expected: { path: OCI_RUNTIME_PATH, sha256: pinnedCrunSha256() ?? null },
    preflight: {
      status: sorted.length === 0 ? "verified" : "refused",
      ...(sorted.length ? { reasons: sorted } : {}),
      checked_at,
      ...(file.identity ? { identity: file.identity } : {}),
    },
    last_start: state?.last_start ?? null,
    ...quarantineReport(),
    ...unpinnedReport(),
    project_exec,
  };
  logOnce(
    sorted.length === 0
      ? "oci-runtime: preflight verified"
      : `oci-runtime: refused reason=${sorted.join(",")}`,
    sorted.length === 0 ? "info" : "error",
  );
  return sorted;
}

/**
 * The gate's pre-create check on a separate host: throws, and logs the
 * project, before any podman create can run.
 */
export async function requireOciRuntimeForStart(
  project_id: string,
  opts: Parameters<typeof evaluateOciRuntime>[0],
): Promise<void> {
  const reasons = await evaluateOciRuntime(opts);
  if (reasons.length === 0) return;
  logger.error(
    `oci-runtime: refused reason=${reasons.join(",")} project=${project_id}`,
  );
  // an invalid mode is refused by the launch gate itself (#1687's error)
  if (opts.mode === "invalid") return;
  throw new OciRuntimeUnavailableError(reasons);
}

/** After a separate start: check, and on anything but a match, stop the
 * container (no runtime call) and hold the host refused. */
export async function verifyStartedRuntime({
  project_id,
  init_pid,
  conmon_pid,
  inspect_oci_runtime,
  deps,
  stop = stopMismatchedContainer,
}: {
  project_id: string;
  init_pid: number;
  conmon_pid: number;
  inspect_oci_runtime?: string;
  deps: PostStartDeps;
  stop?: typeof stopMismatchedContainer;
}): Promise<LastStart> {
  const result = await checkStartedRuntime({
    init_pid,
    conmon_pid,
    container_name: `project-${project_id}`,
    inspect_oci_runtime,
    deps,
  });
  const line = `oci-runtime: last_start matched=${result.matched} init_pid=${init_pid} conmon_pid=${conmon_pid} init_starttime=${result.init_starttime ?? "unknown"} conmon_starttime=${result.conmon_starttime ?? "unknown"} tries=${result.tries} project=${project_id}`;
  if (result.matched === true) {
    publishLastStart(result, false);
    logger.info(line);
    return result;
  }
  return await holdAndStop(project_id, result, stop, line);
}

/** A definite or unresolved mismatch: hold the host refused, then stop the
 * container without running any runtime. */
async function holdAndStop(
  project_id: string,
  result: LastStart,
  stop: typeof stopMismatchedContainer,
  // logged once the hold is in place, before the stop
  line: string,
): Promise<LastStart> {
  const { init_pid, conmon_pid } = result;
  // Held first (the gate refuses at once), and the report says so before the
  // stop runs (the two pidfd polls can take seconds); then the stop's result.
  // If the daemon dies during the stop, the hold stays.
  const entry: QuarantineEntry = {
    project_id,
    container: `project-${project_id}`,
    quarantined_at: new Date().toISOString(),
    reason: result.reason ?? "runtime-mismatch",
    init_pid,
    conmon_pid,
    ...(result.init_starttime ? { init_starttime: result.init_starttime } : {}),
    ...(result.conmon_starttime
      ? { conmon_starttime: result.conmon_starttime }
      : {}),
  };
  quarantineProject(entry);
  publishLastStart({ ...result, matched: false }, true);
  logger.error(line);
  const stopped = await stop(result);
  const last: LastStart = {
    ...result,
    matched: false,
    container_stopped: stopped,
  };
  quarantineProject({ ...entry, container_stopped: stopped });
  publishLastStart(last, true);
  logger.error(
    `oci-runtime: refused reason=runtime-mismatch container_stopped=${stopped} project=${project_id}`,
  );
  return last;
}

/** The report after a start's check: on a mismatch, refused at once (the
 * heartbeat's health condition reads it), not only at the next evaluation:
 * runtime-mismatch, plus hold-not-persisted while the hold's write failed
 * (listed apart from the durable holds). */
function publishLastStart(last: LastStart, refused: boolean): void {
  // only separate hosts check a start (before the first evaluation too)
  const base: OciRuntimeReport = state ?? {
    mode: "separate",
    expected: { path: OCI_RUNTIME_PATH, sha256: pinnedCrunSha256() ?? null },
    preflight: null,
    last_start: null,
  };
  if (!refused) {
    state = { ...base, last_start: last };
    return;
  }
  const { quarantined: _q, hold_not_persisted: _h, ...rest } = base;
  const quarantineCauses: OciRuntimeReason[] = [
    "runtime-mismatch",
    "hold-not-persisted",
    "runtime-quarantine-unreadable",
  ];
  state = {
    ...rest,
    last_start: last,
    preflight: {
      ...(base.preflight ?? {}),
      status: "refused",
      checked_at: new Date().toISOString(),
      reasons: [
        ...new Set([
          ...(base.preflight?.reasons ?? []).filter(
            (r) => !quarantineCauses.includes(r),
          ),
          ...quarantineReasons(),
        ]),
      ].sort() as OciRuntimeReason[],
    },
    ...quarantineReport(),
  };
}

export const REAL_POST_START_DEPS = (): PostStartDeps => ({
  readProc: (pid) => readProcSnapshot(pid),
  procAbsent: (pid) => procAbsent(pid),
  runtimeFile: () => checkRuntimeFile({ lastVerified: verifiedIdentity }),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  runtimeUid: process.getuid?.() ?? -1,
});

// ---------------------------------------------------------------------------
// the running containers of a separate host

/** A running project container, as podman reports it. */
export interface RunningContainer {
  name: string;
  init_pid: number;
  conmon_pid: number;
}

// After this many consecutive evaluations with the same container still
// unknown, the host reports it as stale (still not stopped).
export const STALE_UNKNOWN_EVALUATIONS = 10;

// Until a scan has completed, a separate host can't know that every running
// container runs P, so it refuses starts ("unknown-containers").
let runningScanned = false;
// running containers shown NOT to run P (and not stopped), by name
let unpinned = new Map<string, LastStart>();
// running containers that could not be judged, by name, with how many
// consecutive evaluations they have been unknown
let unknownContainers = new Map<string, { last: LastStart; streak: number }>();
let unpinnedStopped: string[] = [];

export interface OciRuntimeContainerState {
  // false before a scan has completed (or after one failed)
  scanned: boolean;
  unpinned: number;
  unknown: number;
  // unknown for STALE_UNKNOWN_EVALUATIONS or more evaluations in a row
  stale: number;
}

/** The running containers' state, as the last scan left it. */
export function ociRuntimeContainerState(): OciRuntimeContainerState {
  return {
    scanned: runningScanned,
    unpinned: unpinned.size,
    unknown: unknownContainers.size,
    stale: [...unknownContainers.values()].filter(
      (u) => u.streak >= STALE_UNKNOWN_EVALUATIONS,
    ).length,
  };
}

/** The refusal reasons the running containers add (empty: none). */
function containerReasons(): OciRuntimeReason[] {
  const s = ociRuntimeContainerState();
  const reasons: OciRuntimeReason[] = [];
  if (!s.scanned || s.unknown > 0) reasons.push("unknown-containers");
  if (s.unpinned > 0) reasons.push("unpinned-containers");
  if (s.stale > 0) reasons.push("stale-unknown");
  return reasons;
}

/** How the runtime uid report names them: e.g. "unpinned-containers:1",
 * "unknown-containers:unchecked"; empty when the host is clear. */
export function ociRuntimeContainerReason(): string {
  const s = ociRuntimeContainerState();
  const parts: string[] = [];
  if (!s.scanned) parts.push("unknown-containers:unchecked");
  if (s.unpinned > 0) parts.push(`unpinned-containers:${s.unpinned}`);
  if (s.scanned && s.unknown > 0) parts.push(`unknown-containers:${s.unknown}`);
  if (s.stale > 0) parts.push(`stale-unknown:${s.stale}`);
  return parts.join(",");
}

function unpinnedReport(): Pick<
  OciRuntimeReport,
  | "unpinned_containers"
  | "unknown_containers"
  | "stale_unknown_containers"
  | "unpinned_stopped"
> {
  const s = ociRuntimeContainerState();
  return {
    ...(s.unpinned > 0 ? { unpinned_containers: s.unpinned } : {}),
    ...(!s.scanned || s.unknown > 0 ? { unknown_containers: s.unknown } : {}),
    ...(s.stale > 0 ? { stale_unknown_containers: s.stale } : {}),
    ...(unpinnedStopped.length
      ? { unpinned_stopped: [...unpinnedStopped] }
      : {}),
  };
}

const PROJECT_CONTAINER_NAME =
  /^project-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

/**
 * Judge every running project container of a separate host (the post-start
 * check, run on each), at daemon startup and at each evaluation.
 * - startup (after a mode switch: containers started earlier may run another
 *   runtime): each one not matched is stopped without running any runtime,
 *   and left for the operator's `podman rm`; then all are judged again.
 * - periodic: a definite mismatch is held and stopped as after a start; an
 *   unknown one is not stopped (a judge error could hit every container),
 *   but the host stays not separate, and after STALE_UNKNOWN_EVALUATIONS in a
 *   row it is reported stale.
 * The daemon never removes a container's record: that is the operator's.
 * Unknown never counts as matched: a container is set aside as stopped only
 * on positive evidence that both its processes are gone.
 */
export async function scanRunningContainers({
  phase,
  list,
  deps,
  stop = stopMismatchedContainer,
}: {
  phase: "startup" | "periodic";
  list: () => Promise<RunningContainer[]>;
  deps: PostStartDeps;
  stop?: typeof stopMismatchedContainer;
}): Promise<OciRuntimeContainerState> {
  const judge = async (c: RunningContainer) =>
    await checkStartedRuntime({
      init_pid: c.init_pid,
      conmon_pid: c.conmon_pid,
      container_name: c.name,
      deps,
    });
  // A container whose init and conmon are both positively gone (no such
  // process) runs nothing: after a stop here (or after a mismatch's), podman's
  // record still says running until the operator's `podman rm`, so it is
  // listed apart, not judged. A read error is not evidence: it is judged
  // (and so unknown).
  const absent = async (pid: number) =>
    pid > 1 && deps.procAbsent != null && (await deps.procAbsent(pid));
  const live = async (all: RunningContainer[]) => {
    const out: RunningContainer[] = [];
    for (const c of all) {
      if ((await absent(c.init_pid)) && (await absent(c.conmon_pid))) {
        unpinnedStopped = [...new Set([...unpinnedStopped, c.name])];
        continue;
      }
      out.push(c);
    }
    return out;
  };
  let containers = await live(await list());
  const nextUnpinned = new Map<string, LastStart>();
  const nextUnknown = new Map<string, { last: LastStart; streak: number }>();
  const noteUnknown = (name: string, last: LastStart) =>
    nextUnknown.set(name, {
      last,
      streak: (unknownContainers.get(name)?.streak ?? 0) + 1,
    });
  if (phase === "startup") {
    for (const c of containers) {
      const result = await judge(c);
      if (result.matched === true) continue;
      const stopped = await stop(result);
      unpinnedStopped = [...new Set([...unpinnedStopped, c.name])];
      logger.warn(
        `oci-runtime: stopped a container not shown to run P matched=${result.matched} reason=${result.reason ?? "unknown"} container_stopped=${stopped} container=${c.name}`,
      );
    }
    containers = await live(await list());
    for (const c of containers) {
      const result = await judge(c);
      if (result.matched === false) nextUnpinned.set(c.name, result);
      else if (result.matched === "unknown") noteUnknown(c.name, result);
    }
  } else {
    for (const c of containers) {
      const result = await judge(c);
      if (result.matched === true) continue;
      const id = PROJECT_CONTAINER_NAME.exec(c.name)?.[1];
      if (result.matched === false && id != null) {
        await holdAndStop(
          id,
          result,
          stop,
          `oci-runtime: running container matched=false reason=${result.reason ?? "unknown"} project=${id}`,
        );
      } else if (result.matched === false) {
        nextUnpinned.set(c.name, result);
      } else {
        noteUnknown(c.name, result);
      }
    }
  }
  unpinned = nextUnpinned;
  unknownContainers = nextUnknown;
  runningScanned = true;
  const reason = ociRuntimeContainerReason();
  if (reason) logOnce(`oci-runtime: refused reason=${reason}`, "error");
  return ociRuntimeContainerState();
}

/** The running containers are not known now (a listing or a judge failed):
 * the host refuses starts until a scan completes. The unknown streaks are
 * kept, so a container can still become stale. */
export function markOciRuntimeScanUnknown(): void {
  runningScanned = false;
  unpinned = new Map();
}

/** Tests: forget the scans (or, scanned, as after one that found nothing). */
export function resetOciRuntimeScan(scanned = false): void {
  runningScanned = scanned;
  unpinned = new Map();
  unknownContainers = new Map();
  unpinnedStopped = [];
}
