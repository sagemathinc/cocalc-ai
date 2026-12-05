/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

/*
The operator's project-exec helper on a separate host. bootstrap.py renders
and installs it, root's, at PROJECT_EXEC_PATH (in every run that writes the
helpers), then writes a root-owned identity record naming the runtime user and
the helper's digest; a host whose installed copy is not the current render
would run an operator's `podman exec` without the pinned runtime. So a
separate host refuses project starts until the record and the helper both
check out ("project-exec-stale"); a keep-id host only reports it. The
operator's $HOME/cocalc-host/bin/project-exec is a launcher for
PROJECT_EXEC_PATH and is never checked: the daemon's uid can't always enter
that home.

The record's grammar is closed and shared with bootstrap.py
(parse_identity_record); fixtures/project-exec-identity-cases.json is the
table both sides are tested against.
*/

import { constants as fsConstants } from "node:fs";
import { open } from "node:fs/promises";
import { dirname } from "node:path";
import { runtimeUidModeFromEnvFiles } from "./env-file";
import {
  REAL_RUNTIME_FILE_DEPS,
  type FileIdentity,
  type RuntimeFileDeps,
} from "./oci-runtime";

/** sha256 of bootstrap.py's project-exec render (a test keeps them equal). */
export const PROJECT_EXEC_SHA256 =
  "a46567951ddcfa48925a75aaf9d1f6627040e97c6ff14f213eaf04f3ea3b4521";

export const PROJECT_EXEC_PATH = "/usr/local/libexec/cocalc/project-exec";
export const PROJECT_EXEC_IDENTITY_PATH = "/etc/cocalc/project-exec-identity";
// the env files the helper reads its mode from (its own fixed paths)
export const PROJECT_EXEC_ENV_FILES = [
  "/etc/cocalc/project-host.env",
  "/etc/cocalc/project-host.local.env",
];
export const PROJECT_EXEC_IDENTITY_MAX_BYTES = 512;
const HELPER_MAX_BYTES = 64 * 1024;

export type ProjectExecSubReason =
  | "mode-source"
  | "record-missing"
  | "record-unreadable"
  | "record-unsafe"
  | "record-malformed"
  | "record-version"
  | "record-user"
  | "path-unreadable"
  | "path-unsafe"
  | "helper-missing"
  | "helper-unsafe"
  | "sha-mismatch";

export type ProjectExecCheck =
  | { ok: true }
  | { ok: false; reason: ProjectExecSubReason };

export interface ProjectExecIdentity {
  /** the runtime user */
  name: string;
  uid: number;
  gid: number;
  /** always PROJECT_EXEC_PATH */
  path: string;
  sha256: string;
}

const NAME = /^[a-z_][a-z0-9_-]{0,31}$/;
const ID = /^(0|[1-9][0-9]{0,9})$/;
const ID_MAX = 4294967294;
const PATH = /^\/[A-Za-z0-9._/-]{1,255}$/;
const SHA = /^[0-9a-f]{64}$/;

function pathOk(path: string): boolean {
  if (!PATH.test(path) || path === "/" || path.endsWith("/")) return false;
  return path
    .split("/")
    .slice(1)
    .every((part) => part !== "" && part !== "." && part !== "..");
}

function idOk(value: string): boolean {
  return ID.test(value) && Number(value) <= ID_MAX;
}

/** The record's fields, or undefined if data is not exactly one line in the
 * closed grammar naming the canonical helper (bootstrap.py's
 * parse_identity_record does the same). */
export function parseProjectExecIdentity(
  data: Buffer,
): ProjectExecIdentity | undefined {
  if (data.length > PROJECT_EXEC_IDENTITY_MAX_BYTES) return undefined;
  if (data.length === 0 || data[data.length - 1] !== 0x0a) return undefined;
  const line = data.subarray(0, data.length - 1);
  for (const byte of line) {
    // ASCII only; the grammar below excludes control bytes and "\n"
    if (byte > 0x7f) return undefined;
  }
  const fields = line.toString("ascii").split(" ");
  if (fields.length !== 6 || fields[0] !== "v2") return undefined;
  const [, name, uid, gid, path, sha256] = fields;
  if (
    !NAME.test(name) ||
    !idOk(uid) ||
    !idOk(gid) ||
    !pathOk(path) ||
    path !== PROJECT_EXEC_PATH ||
    !SHA.test(sha256)
  )
    return undefined;
  return { name, uid: Number(uid), gid: Number(gid), path, sha256 };
}

/** The runtime uid mode the helper reads from the env files, by the shared
 * rules (runtimeUidModeFromEnvFiles): unset or empty is keep-id. */
export function helperRuntimeUidMode(
  files: (string | null | undefined)[],
): "keep-id" | "separate" | "invalid" {
  const value = runtimeUidModeFromEnvFiles(files);
  if (value == null || value === "" || value === "keep-id") return "keep-id";
  return value === "separate" ? "separate" : "invalid";
}

export interface ProjectExecDeps {
  lstat: RuntimeFileDeps["lstat"];
  hash: RuntimeFileDeps["hash"];
  /** the bytes of a regular file read through an O_RDONLY|O_NOFOLLOW fd
   * (at most limit + 1), with the identity from fstat on that fd */
  read(
    path: string,
    limit: number,
  ): Promise<{ data: Buffer; identity: FileIdentity }>;
  /** an env file's text; null if it doesn't exist, undefined if it can't
   * be read */
  envFile(path: string): Promise<string | null | undefined>;
}

// (lazy: oci-runtime imports this module)
export const REAL_PROJECT_EXEC_DEPS: ProjectExecDeps = {
  lstat: (path) => REAL_RUNTIME_FILE_DEPS.lstat(path),
  hash: (path) => REAL_RUNTIME_FILE_DEPS.hash(path),
  async envFile(path) {
    try {
      const { readFile } = await import("node:fs/promises");
      return await readFile(path, "utf8");
    } catch (err) {
      return (err as { code?: string })?.code === "ENOENT" ? null : undefined;
    }
  },
  async read(path, limit) {
    const fh = await open(
      path,
      fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NOCTTY,
    );
    try {
      const st = await fh.stat({ bigint: true });
      if (!st.isFile()) throw new Error("not a regular file");
      const buffer = Buffer.alloc(limit + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await fh.read(
          buffer,
          length,
          buffer.length - length,
          null,
        );
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      return {
        data: buffer.subarray(0, length),
        identity: {
          dev: `${st.dev}`,
          ino: `${st.ino}`,
          size: `${st.size}`,
          mtime: `${st.mtimeNs}`,
          ctime: `${st.ctimeNs}`,
        },
      };
    } finally {
      await fh.close();
    }
  },
};

function sameFile(a: FileIdentity, b: FileIdentity): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

/** Every directory from "/" down to path's parent. */
function directories(path: string): string[] {
  const out: string[] = [];
  for (let dir = dirname(path); ; dir = dirname(dir)) {
    out.unshift(dir);
    if (dir === "/") break;
  }
  return out;
}

const NO_GROUP_OTHER_WRITE = 0o022;

function unreadable(err: unknown): boolean {
  const code = (err as { code?: string })?.code;
  return code === "EACCES" || code === "EPERM";
}

/**
 * Check the identity record, then the helper, as the daemon's uid, never
 * following a symlink: the first failure found is the sub-reason.
 */
export async function checkProjectExec({
  recordPath = PROJECT_EXEC_IDENTITY_PATH,
  helperPath = PROJECT_EXEC_PATH,
  expectedSha256 = PROJECT_EXEC_SHA256,
  daemonUid = process.getuid?.(),
  daemonGid = process.getgid?.(),
  effectiveMode,
  deps = REAL_PROJECT_EXEC_DEPS,
}: {
  recordPath?: string;
  /** tests only: the record always names PROJECT_EXEC_PATH */
  helperPath?: string;
  expectedSha256?: string;
  /** the runtime user's ids, which the record must name */
  daemonUid?: number;
  daemonGid?: number;
  // the daemon's own mode (its process env, which may also come from where
  // the helper can't see): on a separate host the helper must read the same
  effectiveMode?: "keep-id" | "separate" | "invalid";
  deps?: ProjectExecDeps;
} = {}): Promise<ProjectExecCheck> {
  const fail = (reason: ProjectExecSubReason): ProjectExecCheck => ({
    ok: false,
    reason,
  });
  // a permission error is unreadable, any other unexpected error unsafe,
  // for the part being checked
  let stage: "record" | "helper" = "record";
  try {
    if (effectiveMode === "separate") {
      const files = await Promise.all(
        PROJECT_EXEC_ENV_FILES.map((path) => deps.envFile(path)),
      );
      if (helperRuntimeUidMode(files) !== "separate")
        return fail("mode-source");
    }
    // the record: root's, in root-owned directories, mode 0644
    for (const dir of directories(recordPath)) {
      const facts = await deps.lstat(dir);
      if (facts == null) return fail("record-missing");
      if (
        facts.type !== "dir" ||
        facts.uid !== 0 ||
        facts.mode & NO_GROUP_OTHER_WRITE
      )
        return fail("record-unsafe");
    }
    const recordFacts = await deps.lstat(recordPath);
    if (recordFacts == null) return fail("record-missing");
    if (
      recordFacts.type !== "file" ||
      recordFacts.uid !== 0 ||
      (recordFacts.mode & 0o7777) !== 0o644
    )
      return fail("record-unsafe");
    const read = await deps.read(recordPath, PROJECT_EXEC_IDENTITY_MAX_BYTES);
    if (!sameFile(read.identity, recordFacts.identity))
      return fail("record-unsafe");
    const identity = parseProjectExecIdentity(read.data);
    if (identity == null) return fail("record-malformed");
    if (identity.sha256 !== expectedSha256) return fail("record-version");
    // the helper runs podman as the runtime user, which is this daemon
    if (
      daemonUid == null ||
      daemonGid == null ||
      identity.uid !== daemonUid ||
      identity.gid !== daemonGid
    )
      return fail("record-user");

    // the helper: every directory and the file root's, none writable by
    // group or other
    stage = "helper";
    const helper = helperPath;
    for (const dir of directories(helper)) {
      const facts = await deps.lstat(dir);
      if (facts == null) return fail("helper-missing");
      if (
        facts.type !== "dir" ||
        facts.uid !== 0 ||
        facts.mode & NO_GROUP_OTHER_WRITE
      )
        return fail("path-unsafe");
    }
    const helperFacts = await deps.lstat(helper);
    if (helperFacts == null) return fail("helper-missing");
    if (
      helperFacts.type !== "file" ||
      helperFacts.uid !== 0 ||
      (helperFacts.mode & 0o7777) !== 0o755
    )
      return fail("helper-unsafe");
    if (Number(helperFacts.identity.size) > HELPER_MAX_BYTES)
      return fail("sha-mismatch");
    const hashed = await deps.hash(helper).catch((err) => {
      if (unreadable(err)) throw err;
      return undefined;
    });
    if (hashed == null || !sameFile(hashed.identity, helperFacts.identity))
      return fail("helper-unsafe");
    if (hashed.sha256 !== expectedSha256) return fail("sha-mismatch");
    return { ok: true };
  } catch (err) {
    if (unreadable(err))
      return fail(stage === "record" ? "record-unreadable" : "path-unreadable");
    return fail(stage === "record" ? "record-unsafe" : "path-unsafe");
  }
}
