/*
Given a path to a folder on the filesystem, this provides
a wrapper class with an API similar to the fs/promises modules,
but which only allows access to files in that folder.
It's a bit simpler with return data that is always
serializable.

Absolute and relative paths are considered as relative to the input folder path.

REFERENCE: We don't use https://github.com/metarhia/sandboxed-fs, but did
look at the code.

NOTE: Using `openat2`/`*at` descriptor-anchored operations for sandboxed path
resolution is a standard hardening pattern in container software, including
Docker and runc.

SECURITY:

The main race risk in this module is TOCTOU path replacement (especially
symlink swaps) between validation and filesystem operations.

Current status:

1. `readFile`/`writeFile`/`appendFile` in safe mode now use file descriptors,
   then verify `/proc/self/fd/<fd>` resolves inside the sandbox root before
   reading/writing.
2. This closes the most important content read/write race for existing files.
3. A create fast-path intentionally skips fd verification for brand new files
   to preserve watcher event ordering (`add`, then later `unlink`).

Remaining work:

- Some paths still fall back to Node path APIs when openat2 is explicitly
  disabled (`COCALC_SANDBOX_OPENAT2=off`), so those fallback paths must remain
  conservative and fail-closed.
- Full end-state is descriptor-anchored path resolution for all mutating ops
  (see [src/.agents/sandbox.md](./src/.agents/sandbox.md), task list SBOX-*).

*/

import {
  chmod as chmodNode,
  copyFile as copyFileNode,
  cp,
  constants,
  link,
  lstat,
  open,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  rmdir,
  mkdir,
  stat,
  symlink,
  unlink,
  utimes,
  lutimes,
} from "node:fs/promises";
import {
  close as closeFdCallback,
  createWriteStream as createNodeWriteStream,
  fstat as fstatCallback,
  type ReadStream,
  readFile as readFileFdCallback,
  statSync,
  write as writeFdCallback,
  type WriteStream,
  writeFile as writeFileFdCallback,
} from "node:fs";
import { promisify } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import { move } from "fs-extra";
import { exists } from "@cocalc/backend/misc/async-utils-node";
import nodePath, { basename, dirname, join, posix } from "node:path";
import { replace_all } from "@cocalc/util/misc";
import find, { type FindOptions } from "./find";
import ripgrep, { type RipgrepOptions } from "./ripgrep";
import fd, { type FdOptions } from "./fd";
import dust, { type DustOptions } from "./dust";
import du, { type DuOptions } from "./du";
import rustic from "./rustic";
import { type ExecOutput } from "./exec";
import { rusticRepo, data } from "@cocalc/backend/data";
import { type OuchOptions } from "./ouch";
import cpExec from "./cp";
import {
  type CopyOptions,
  type FileDescription,
  type PatchWriteRequest,
  type RemoveDirOptions,
  type RemoveOptions,
  type SaveSyncedFileOptions,
  type SaveSyncedFileResult,
} from "@cocalc/conat/files/fs";
export { type CopyOptions };
import { ConatError } from "@cocalc/conat/core/client";
import {
  validateFileChunkWrite,
  validateFileRange,
  type FileChunkWriteOptions,
  type FileChunkWriteResult,
  type FileHashResult,
  type FileRangeOptions,
  type FileRangeResult,
} from "@cocalc/conat/files/chunked-transfer";
import getListing, { type Files } from "./get-listing";
import LRU from "lru-cache";
import TTL from "@isaacs/ttlcache";
import watch, { type WatchIterator, type WatchOptions } from "./watch";
import { sha1 } from "@cocalc/backend/sha1";
import {
  apply_patch,
  make_patch,
  type CompressedPatch,
} from "@cocalc/util/dmp";
import getLogger from "@cocalc/backend/logger";
import {
  privilegedRemoveDirTarget,
  privilegedRemoveTarget,
  runPrivilegedDelete,
} from "./privileged-delete";

import {
  SyncFsWatchStore,
  carryOverFsHeads,
  removeSnapshotStoreLater,
} from "./sync-fs-watch";
export { SyncFsWatchStore };
import { sha256 } from "./saved-file";
import { SyncFsService } from "./sync-fs-service";
import { runNativeFsTask } from "./native-fs-limit";
import { withPathLocks } from "./path-lock";

const logger = getLogger("sandbox:fs");

// The path with symlinks resolved, for G6 lock keys: of the path itself if it
// exists, else of its nearest existing ancestor (the rest appended).  Only a
// lock key: never used to open anything.
async function resolvedLockKey(path: string): Promise<string> {
  let rest = "";
  let current = path;
  for (;;) {
    try {
      const real = await realpath(current);
      return rest ? join(real, rest) : real;
    } catch {
      const parent = dirname(current);
      if (parent === current) return path;
      rest = rest ? join(basename(current), rest) : basename(current);
      current = parent;
    }
  }
}
const OPENAT2_SETTING = (process.env.COCALC_SANDBOX_OPENAT2 ?? "")
  .trim()
  .toLowerCase();
const OPENAT2_DISABLED = ["0", "false", "no", "off"].includes(OPENAT2_SETTING);

interface OpenAt2SandboxRoot {
  mkdir(path: string, recursive?: boolean | null, mode?: number | null): void;
  unlink(path: string): void;
  rmdir(path: string): void;
  rename(oldPath: string, newPath: string): void;
  renameNoReplace?(oldPath: string, newPath: string): void;
  link?(oldPath: string, newPath: string): void;
  symlink?(target: string, newPath: string): void;
  chmod(path: string, mode: number): void;
  truncate(path: string, len: number): void;
  copyFile(
    src: string,
    dest: string,
    mode?: number | null,
  ): void | Promise<void>;
  copyFileNoReplace(src: string, dest: string): void | Promise<void>;
  openRead?(path: string): number;
  openWrite?(
    path: string,
    create?: boolean | null,
    truncate?: boolean | null,
    append?: boolean | null,
    mode?: number | null,
  ): number;
  rm?(
    path: string,
    recursive?: boolean | null,
    force?: boolean | null,
  ): void | Promise<void>;
  utimes?(path: string, atimeNs: number, mtimeNs: number): void;
}

// max time code can run (in safe mode), e.g., for find,
// ripgrep, fd, and dust.
const MAX_TIMEOUT = 5_000;

// Maximum amount of memory for the "last value on disk" data, which
// supports a much better "sync with file state on disk" algorithm.
const MAX_LAST_ON_DISK = 50_000_000; // 50 MB
const LAST_ON_DISK_TTL = 1000 * 60 * 5; // 5 minutes

// when any frontend browser client saves a file to disk as part
// of a sync editing session, seeing the file change on disk to
// equal that exact value (sha1 hash) will NOT trigger a change
// event for several seconds.  This avoids some edge cases where
// you type a little, write something to disk, then type a little
// more and find that what you just types gets reset to what was
// on disk, or gets doubled (either way). Basically, this is a simple
// way to prevent all the "frequent save while editing" issues,
// while mostly still mostly allowing collaboration via disk with
// other editors (e.g., vscode).
const LAST_ON_DISK_TTL_HASH = 1000 * 15;

const readFileByFd = (fd: number, encoding?: any): Promise<string | Buffer> =>
  new Promise((resolve, reject) => {
    readFileFdCallback(fd, encoding as any, (err, data) => {
      if (err != null) {
        reject(err);
        return;
      }
      resolve(data as any);
    });
  });

const closeFd = (fd: number): Promise<void> =>
  new Promise((resolve, reject) => {
    closeFdCallback(fd, (err) => {
      if (err != null) {
        reject(err);
        return;
      }
      resolve();
    });
  });

const writeFileByFd = (
  fd: number,
  data: string | Buffer,
  options?: any,
): Promise<void> =>
  new Promise((resolve, reject) => {
    const cb = (err: NodeJS.ErrnoException | null) => {
      if (err != null) {
        reject(err);
        return;
      }
      resolve();
    };
    if (options === undefined) {
      (writeFileFdCallback as any)(fd, data as any, cb);
      return;
    }
    (writeFileFdCallback as any)(fd, data as any, options as any, cb);
  });

const fstatFd = promisify(fstatCallback);
const writeFd = (
  fd: number,
  buffer: Buffer,
  offset: number,
  length: number,
  position: number,
): Promise<number> =>
  new Promise((resolve, reject) => {
    writeFdCallback(fd, buffer, offset, length, position, (err, written) => {
      if (err != null) {
        reject(err);
        return;
      }
      resolve(written);
    });
  });

// Write all of data at position through fd (write may be partial).
async function writeAllAt(
  write: (
    buffer: Buffer,
    offset: number,
    length: number,
    position: number,
  ) => Promise<number>,
  data: Buffer,
  position: number,
): Promise<void> {
  let written = 0;
  while (written < data.length) {
    const n = await write(
      data,
      written,
      data.length - written,
      position + written,
    );
    if (n <= 0) {
      throw new Error("EIO: short write");
    }
    written += n;
  }
}

function regularFileRequired(path: string): NodeJS.ErrnoException {
  const err: NodeJS.ErrnoException = new Error(
    `EACCES: regular file required, open '${path}'`,
  );
  err.code = "EACCES";
  err.path = path;
  return err;
}

const DEFAULT_FILE_DESCRIPTION_TEXT_BYTES = 2000;
const DEFAULT_FILE_DESCRIPTION_HEX_BYTES = 512;

function looksLikeTextBuffer(buffer: Buffer): boolean {
  if (buffer.length === 0) return true;
  let suspicious = 0;
  for (const byte of buffer) {
    if (byte === 0) return false;
    if (
      (byte < 32 && byte !== 9 && byte !== 10 && byte !== 13) ||
      byte === 127
    ) {
      suspicious += 1;
    }
  }
  const text = buffer.toString("utf8");
  const replacementCount = Array.from(text).reduce(
    (count, ch) => count + (ch === "\uFFFD" ? 1 : 0),
    0,
  );
  return (
    suspicious / Math.max(buffer.length, 1) < 0.1 &&
    replacementCount / Math.max(text.length, 1) < 0.02
  );
}

function formatHexSnippet(buffer: Buffer): string {
  const lines: string[] = [];
  for (let offset = 0; offset < buffer.length; offset += 16) {
    const chunk = buffer.subarray(offset, offset + 16);
    const hex = Array.from(chunk, (byte) => byte.toString(16).padStart(2, "0"));
    const paddedHex = Array.from({ length: 16 }, (_, idx) => hex[idx] ?? "  ");
    const left = paddedHex.slice(0, 8).join(" ");
    const right = paddedHex.slice(8).join(" ");
    const ascii = Array.from(chunk, (byte) =>
      byte >= 32 && byte <= 126 ? String.fromCharCode(byte) : ".",
    ).join("");
    lines.push(
      `${offset.toString(16).padStart(8, "0")}  ${left}  ${right}  |${ascii.padEnd(16, ".")}|`,
    );
  }
  return lines.join("\n");
}

const toTimespecNs = (value: number | string | Date): number => {
  const seconds =
    value instanceof Date ? value.getTime() / 1000 : Number(value as any);
  if (!Number.isFinite(seconds)) {
    throw new TypeError(`Invalid time value: ${value}`);
  }
  return Math.trunc(seconds * 1_000_000_000);
};

interface Options {
  // unsafeMode -- if true, assume security model where user is running this
  // themself, e.g., in a project, so no security is needed at all.
  unsafeMode?: boolean;
  // readonly -- only allow operations that don't change files
  readonly?: boolean;
  // optional path to treat as "/" when mounted/available.
  // if set but unavailable, operations fail.
  rootfs?: string;
  // optional path to treat as disk-backed temporary storage when
  // mounted/available. This is exposed at /tmp.
  scratch?: string;
  // optional path to treat as host-shared scratch storage when
  // mounted/available. This is exposed at /scratch.
  sharedScratch?: string;
  // absolute paths to treat as aliases for the project home mount.
  homeAliases?: string[];
  host?: string;
  rusticRepo?: string;
  // Explicitly allow hard link creation in safe mode.
  allowSafeModeHardlink?: boolean;
  // Explicitly allow symlink creation in safe mode.
  allowSafeModeSymlink?: boolean;
  // Test/development escape hatch for code paths that exercise the generic
  // filesystem API but are not specifically testing native openat2 behavior.
  disableOpenAt2?: boolean;
}

function normalizeHomeAliases(homeAliases?: string[]): string[] {
  const normalized = new Set<string>();
  for (const alias of homeAliases ?? []) {
    if (typeof alias !== "string") continue;
    const trimmed = alias.trim();
    if (!trimmed.startsWith("/")) continue;
    normalized.add(posix.resolve("/", trimmed));
  }
  return [...normalized];
}

export function relativePathWithin(
  candidatePath: string,
  basePath: string,
  pathApi: Pick<typeof nodePath, "isAbsolute" | "relative" | "sep"> = nodePath,
): string | undefined {
  const rel = pathApi.relative(basePath, candidatePath);
  if (rel === "") return "";
  if (
    rel === ".." ||
    rel.startsWith(`..${pathApi.sep}`) ||
    pathApi.isAbsolute(rel)
  ) {
    return;
  }
  return rel;
}

// realpath of a path whose tail may not exist yet: resolve the deepest
// existing ancestor and append the rest.
async function realpathOfPossiblyMissing(p: string): Promise<string> {
  const rest: string[] = [];
  let cur = p;
  for (;;) {
    try {
      return join(await realpath(cur), ...rest.reverse());
    } catch (err: any) {
      if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") throw err;
      const parent = dirname(cur);
      if (parent == cur) throw err;
      rest.push(basename(cur));
      cur = parent;
    }
  }
}

// True if `candidate` is `base` or inside it. Compares by path segments
// (relativePathWithin), so a base of "/" is handled.
export function isSameOrWithin(candidate: string, base: string): boolean {
  return relativePathWithin(candidate, base) !== undefined;
}

async function assertNotCopyIntoSelf(
  srcAbs: string,
  destAbs: string,
  destInput: string,
): Promise<void> {
  const srcReal = await realpath(srcAbs);
  const destReal = await realpathOfPossiblyMissing(destAbs);
  if (isSameOrWithin(destReal, srcReal)) {
    const e: NodeJS.ErrnoException = new Error(
      `SystemError [ERR_FS_CP_EINVAL]: cannot copy ${srcAbs} to a subdirectory of self ${destAbs}`,
    );
    e.code = "ERR_FS_CP_EINVAL";
    e.path = destInput;
    throw e;
  }
}

// If you add any methods below that are NOT for the public api
// be sure to exclude them here!
const INTERNAL_METHODS = new Set([
  "safeAbsPath",
  "safeAbsPaths",
  "constructor",
  "path",
  "homeAliases",
  "resolveHomeAlias",
  "unsafeMode",
  "readonly",
  "rootfs",
  "rootfsEnabled",
  "scratch",
  "scratchEnabled",
  "sharedScratch",
  "sharedScratchEnabled",
  "allowSafeModeHardlink",
  "allowSafeModeSymlink",
  "openAt2Disabled",
  "assertWritable",
  "resolveSandboxPath",
  "resolveWritableSandboxPath",
  "resolveWritableSandboxPaths",
  "resolveReadWriteSandboxPaths",
  "verifySameInode",
  "preflightExistingSource",
  "verifyExistingAncestorInSandbox",
  "isInsideSandbox",
  "rusticRepo",
  "host",
  "readFileLock",
  "_lockFile",
  "lastOnDisk",
  "lastOnDiskHash",
  "readFileIgnoringLock",
  "openAt2Roots",
  "openAt2InitErrors",
  "openAt2ModeLogged",
  "openAt2RootIdentities",
  "sandboxBasePathCache",
  "resolveSandboxBasePathForComparison",
  "ensureFdInSandbox",
  "ensureHandleMatchesPath",
  "canonicalIdentityForOpenedHandle",
  "openVerifiedHandle",
  "openReadOnlySubtree",
  "createAuthorizedReadStream",
  "cpDirectoryRequiresRecursiveError",
  "cpUnsupportedTypeError",
  "cpDestNotDirectoryError",
  "cpFileToDirectoryError",
  "cpSameFileError",
  "cpSafeSymlink",
  "cpSafeDirectoryRecursive",
  "cpSafeOne",
  "copyFileNoReplaceUnsafe",
  "isDereferencedNoReplaceMerge",
  "cpMergeNoReplaceUnsafe",
  "cpMergeNoReplaceUnsafeWalk",
  "resolveAnchoredPath",
]);

export class SandboxedFilesystem {
  public readonly homeAliases: string[];
  public readonly unsafeMode: boolean;
  public readonly readonly: boolean;
  public readonly rootfs?: string;
  private rootfsEnabled = false;
  public readonly scratch?: string;
  private scratchEnabled = false;
  public readonly sharedScratch?: string;
  private sharedScratchEnabled = false;
  public readonly allowSafeModeHardlink: boolean;
  public readonly allowSafeModeSymlink: boolean;
  private readonly openAt2Disabled: boolean;
  public rusticRepo: string;
  private host?: string;
  private openAt2Roots = new Map<string, OpenAt2SandboxRoot | null>();
  private openAt2InitErrors = new Map<string, Error>();
  private openAt2ModeLogged = new Set<string>();
  private openAt2RootIdentities = new Map<string, string | null>();
  private sandboxBasePathCache = new Map<string, string>();
  private lastOnDisk = new LRU<string, string>({
    maxSize: MAX_LAST_ON_DISK,
    sizeCalculation: (value) => value.length + 1, // must be positive!
    ttl: LAST_ON_DISK_TTL,
  });
  private lastOnDiskHash = new TTL<string, boolean>({
    ttl: LAST_ON_DISK_TTL_HASH,
  });

  constructor(
    // path should be the path to a FOLDER on the filesystem (not a file)
    public readonly path: string,
    {
      unsafeMode = false,
      readonly = false,
      rootfs,
      scratch,
      sharedScratch,
      homeAliases,
      host = "global",
      rusticRepo: repo,
      allowSafeModeHardlink = false,
      allowSafeModeSymlink = false,
      disableOpenAt2 = false,
    }: Options = {},
  ) {
    this.homeAliases = normalizeHomeAliases(homeAliases);
    this.unsafeMode = !!unsafeMode;
    this.readonly = !!readonly;
    this.rootfs = rootfs;
    this.scratch = scratch;
    this.sharedScratch = sharedScratch;
    this.host = host;
    this.allowSafeModeHardlink = allowSafeModeHardlink;
    this.allowSafeModeSymlink = allowSafeModeSymlink;
    this.openAt2Disabled = disableOpenAt2;
    this.rusticRepo = repo ?? rusticRepo;
    for (const f in this) {
      if (INTERNAL_METHODS.has(f)) {
        continue;
      }
      const orig = this[f];
      // @ts-ignore
      this[f] = async (...args) => {
        try {
          // @ts-ignore
          return await orig(...args);
        } catch (err) {
          let sandboxBasePath = this.path;
          try {
            if (typeof args?.[0] === "string") {
              sandboxBasePath = (await this.resolvePathInSandbox(args[0]))
                .sandboxBasePath;
            } else {
              sandboxBasePath = await this.resolveSandboxBasePath();
            }
          } catch {
            // keep original error, and best-effort sanitize with home path
          }
          if (typeof err?.path == "string") {
            if (relativePathWithin(err.path, sandboxBasePath) != null) {
              err.path = this.toSandboxRelativePath(err.path, sandboxBasePath);
            } else if (relativePathWithin(err.path, this.path) != null) {
              err.path = this.toSandboxRelativePath(err.path, this.path);
            }
          }
          if (typeof err?.message == "string") {
            err.message = replace_all(
              err.message,
              `${sandboxBasePath}${nodePath.sep}`,
              "",
            );
            if (sandboxBasePath != this.path) {
              err.message = replace_all(
                err.message,
                `${this.path}${nodePath.sep}`,
                "",
              );
            }
          }
          this.logSecurityDenial(f, args, err);
          throw err;
        }
      };
    }
  }

  private resolveHomeAlias(resolvedInput: string): string | undefined {
    for (const alias of this.homeAliases) {
      if (resolvedInput === alias || resolvedInput.startsWith(`${alias}/`)) {
        return alias;
      }
    }
    return;
  }

  private isSecurityDenial(err: any): boolean {
    if (err == null) {
      return false;
    }
    if (
      err?.code === "EACCES" ||
      err?.code === "EPERM" ||
      err?.code === "ESTALE"
    ) {
      return true;
    }
    if (typeof err?.message === "string") {
      return err.message.includes("outside of sandbox");
    }
    return false;
  }

  private logSecurityDenial(method: string, args: unknown[], err: any): void {
    if (this.unsafeMode || !this.isSecurityDenial(err)) {
      return;
    }
    const requestedPath = typeof args?.[0] === "string" ? args[0] : undefined;
    logger.warn("sandbox security deny", {
      method,
      mode: this.unsafeMode ? "unsafe" : "safe",
      path: requestedPath,
      code: err?.code,
      message: typeof err?.message === "string" ? err.message : String(err),
    });
  }

  private logOpenAt2Mode(
    basePath: string,
    mode: "openat2" | "node-fallback" | "unsafe" | "hard-fail",
    reason: string,
    err?: unknown,
  ): void {
    const key = `${basePath}:${mode}`;
    if (this.openAt2ModeLogged.has(key)) {
      return;
    }
    this.openAt2ModeLogged.add(key);
    const payload = {
      basePath,
      mode,
      reason,
      platform: process.platform,
      envSetting: process.env.COCALC_SANDBOX_OPENAT2 ?? null,
      err: err == null ? undefined : String(err),
    };
    if (mode === "openat2" || mode === "unsafe") {
      logger.info("sandbox openat2 mode", payload);
      return;
    }
    if (mode === "hard-fail") {
      logger.error("sandbox openat2 mode", payload);
      return;
    }
    logger.warn("sandbox openat2 mode", payload);
  }

  private isOpenAt2Enabled(): boolean {
    return (
      !this.unsafeMode &&
      process.platform === "linux" &&
      !OPENAT2_DISABLED &&
      !this.openAt2Disabled
    );
  }

  private makeOpenAt2RequiredError(
    basePath: string,
    reason: string,
    cause?: unknown,
  ): Error {
    const err = new Error(
      `openat2 is required in safe mode (${reason}). ` +
        `To explicitly disable openat2 and accept fallback behavior, set COCALC_SANDBOX_OPENAT2=off.`,
    );
    if (cause !== undefined) {
      (err as any).cause = cause;
    }
    this.openAt2RootIdentities.set(
      basePath,
      this.getOpenAt2BaseIdentity(basePath),
    );
    this.openAt2InitErrors.set(basePath, err);
    this.logOpenAt2Mode(basePath, "hard-fail", reason, cause);
    return err;
  }

  private getOpenAt2Root(): OpenAt2SandboxRoot | null {
    return this.getOpenAt2RootForBase(this.path);
  }

  private getOpenAt2RootForBase(basePath: string): OpenAt2SandboxRoot | null {
    if (this.unsafeMode) {
      this.logOpenAt2Mode(basePath, "unsafe", "unsafe mode enabled");
      return null;
    }
    const currentIdentity = this.getOpenAt2BaseIdentity(basePath);
    const cachedIdentity = this.openAt2RootIdentities.get(basePath);
    if (
      (this.openAt2Roots.has(basePath) ||
        this.openAt2InitErrors.has(basePath)) &&
      cachedIdentity !== undefined &&
      cachedIdentity !== currentIdentity
    ) {
      this.invalidateOpenAt2Root(basePath);
    }
    const initError = this.openAt2InitErrors.get(basePath);
    if (initError != null) {
      throw initError;
    }
    if (OPENAT2_DISABLED || this.openAt2Disabled) {
      this.logOpenAt2Mode(
        basePath,
        "node-fallback",
        this.openAt2Disabled
          ? "explicitly disabled by SandboxedFilesystem option"
          : `explicitly disabled via COCALC_SANDBOX_OPENAT2='${OPENAT2_SETTING || "(empty)"}'`,
      );
      this.openAt2Roots.set(basePath, null);
      return null;
    }
    if (process.platform !== "linux") {
      throw this.makeOpenAt2RequiredError(
        basePath,
        `platform '${process.platform}' is not supported`,
      );
    }
    if (this.openAt2Roots.has(basePath)) {
      return this.openAt2Roots.get(basePath) ?? null;
    }
    try {
      const { SandboxRoot } = require("@cocalc/openat2") as {
        SandboxRoot: new (root: string) => OpenAt2SandboxRoot;
      };
      const root = new SandboxRoot(basePath);
      this.openAt2Roots.set(basePath, root);
      this.openAt2RootIdentities.set(basePath, currentIdentity);
      this.logOpenAt2Mode(basePath, "openat2", "native addon initialized");
      return root;
    } catch (err) {
      throw this.makeOpenAt2RequiredError(
        basePath,
        "native addon initialization failed",
        err,
      );
    }
  }

  private parseOpenAt2Error(err: any): { code?: string; message: string } {
    const message =
      typeof err?.message === "string" ? err.message : String(err ?? "unknown");
    const m = message.match(/^([A-Z][A-Z0-9_]+):\s*(.*)$/);
    if (m) {
      return { code: m[1], message: m[2] };
    }
    const osErr = message.match(/\(os error (\d+)\)/i);
    if (osErr) {
      const errno = parseInt(osErr[1], 10);
      const code = {
        1: "EPERM",
        2: "ENOENT",
        13: "EACCES",
        17: "EEXIST",
        18: "EXDEV",
        20: "ENOTDIR",
        21: "EISDIR",
        22: "EINVAL",
        38: "ENOSYS",
        39: "ENOTEMPTY",
        40: "ELOOP",
      }[errno];
      if (code) {
        return { code, message };
      }
    }
    return { message };
  }

  private throwIfOpenAt2Unavailable(
    sandboxBasePath: string,
    operation: string,
    err: unknown,
  ): void {
    const { code } = this.parseOpenAt2Error(err);
    if (code === "ENOSYS") {
      throw this.makeOpenAt2RequiredError(
        sandboxBasePath,
        `native ${operation} reported ${code}`,
        err,
      );
    }
  }

  private invalidateOpenAt2Root(basePath: string): void {
    this.openAt2Roots.delete(basePath);
    this.openAt2InitErrors.delete(basePath);
    this.openAt2RootIdentities.delete(basePath);
  }

  close(): void {
    this.openAt2Roots.clear();
    this.openAt2InitErrors.clear();
    this.openAt2ModeLogged.clear();
    this.openAt2RootIdentities.clear();
    this.sandboxBasePathCache.clear();
    this.lastOnDisk.clear();
    this.lastOnDiskHash.clear();
    this.lastOnDiskHash.cancelTimer();
  }

  private getOpenAt2BaseIdentity(basePath: string): string | null {
    try {
      const st = statSync(basePath);
      return `${st.dev}:${st.ino}`;
    } catch {
      return null;
    }
  }

  private shouldRetryOpenAt2PathError(err: any): boolean {
    const code = this.parseOpenAt2Error(err).code ?? err?.code;
    return code === "ENOENT" || code === "ESTALE";
  }

  private async openAt2WriteWithRetry({
    path,
    create,
    truncate,
    append,
    mode,
    missingAsEtagMismatch = false,
  }: {
    path: string;
    create: boolean;
    truncate: boolean;
    append: boolean;
    mode: number;
    missingAsEtagMismatch?: boolean;
  }): Promise<number | null> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const openAt2Target = await this.getOpenAt2PathTarget(path);
      if (
        openAt2Target == null ||
        typeof openAt2Target.root.openWrite !== "function"
      ) {
        return null;
      }
      try {
        return openAt2Target.root.openWrite(
          openAt2Target.rel,
          create,
          truncate,
          append,
          mode,
        );
      } catch (err) {
        const { code } = this.parseOpenAt2Error(err);
        this.throwIfOpenAt2Unavailable(
          openAt2Target.sandboxBasePath,
          "openWrite",
          err,
        );
        if (this.shouldRetryOpenAt2PathError(err) && attempt === 0) {
          this.invalidateOpenAt2Root(openAt2Target.sandboxBasePath);
          continue;
        }
        if (code === "ENOENT" && missingAsEtagMismatch) {
          const e: NodeJS.ErrnoException = new Error(
            "Mismatched base version for patch write",
          );
          e.code = "ETAG_MISMATCH";
          e.path = path;
          throw e;
        }
        this.throwOpenAt2PathError(path, err);
      }
    }
    return null;
  }

  private throwOpenAt2PathError(path: string, err: any): never {
    const parsed = this.parseOpenAt2Error(err);
    const code = parsed.code ?? err?.code;
    if (code === "ELOOP" || code === "EXDEV" || code === "ENOTDIR") {
      const outside: NodeJS.ErrnoException = new Error(
        `realpath of '${path}' resolves to a path outside of sandbox`,
      );
      outside.code = "EACCES";
      outside.path = path;
      throw outside;
    }
    const e: NodeJS.ErrnoException =
      err instanceof Error ? err : new Error(parsed.message);
    if (code != null) {
      e.code = code;
      if (typeof e.message === "string" && !e.message.includes(code)) {
        e.message = `${code}: ${parsed.message}`;
      }
    }
    if (e.path == null) {
      e.path = path;
    }
    throw e;
  }

  private toOpenAt2RelativePath(
    pathInSandbox: string,
    sandboxBasePath: string,
  ): string | null {
    if (!pathInSandbox.startsWith(sandboxBasePath + "/")) {
      return null;
    }
    const rel = pathInSandbox.slice(sandboxBasePath.length + 1);
    if (rel == "") {
      return null;
    }
    return rel;
  }

  private async getOpenAt2PathTarget(path: string): Promise<{
    root: OpenAt2SandboxRoot;
    rel: string;
    sandboxBasePath: string;
  } | null> {
    const { pathInSandbox, sandboxBasePath } =
      await this.resolvePathInSandbox(path);
    const root =
      sandboxBasePath === this.path
        ? this.getOpenAt2Root()
        : this.getOpenAt2RootForBase(sandboxBasePath);
    if (root == null) {
      return null;
    }
    const rel = this.toOpenAt2RelativePath(pathInSandbox, sandboxBasePath);
    if (rel == null) {
      return null;
    }
    return { root, rel, sandboxBasePath };
  }

  private async getOpenAt2DualPathTarget(
    src: string,
    dest: string,
  ): Promise<{
    root: OpenAt2SandboxRoot;
    srcRel: string;
    destRel: string;
    sandboxBasePath: string;
  } | null> {
    const [srcResolved, destResolved] = await Promise.all([
      this.resolvePathInSandbox(src),
      this.resolvePathInSandbox(dest),
    ]);
    if (srcResolved.sandboxBasePath !== destResolved.sandboxBasePath) {
      return null;
    }
    const root = this.getOpenAt2RootForBase(srcResolved.sandboxBasePath);
    if (root == null) {
      return null;
    }
    const srcRel = this.toOpenAt2RelativePath(
      srcResolved.pathInSandbox,
      srcResolved.sandboxBasePath,
    );
    const destRel = this.toOpenAt2RelativePath(
      destResolved.pathInSandbox,
      destResolved.sandboxBasePath,
    );
    if (srcRel == null || destRel == null) {
      return null;
    }
    return {
      root,
      srcRel,
      destRel,
      sandboxBasePath: srcResolved.sandboxBasePath,
    };
  }

  private async getPrivilegedDeleteTarget(
    path: string,
  ): Promise<{ root: string; rel: string }> {
    const { pathInSandbox, sandboxBasePath } =
      await this.resolvePathInSandbox(path);
    if (sandboxBasePath === this.path || sandboxBasePath === this.scratch) {
      const rel = this.toOpenAt2RelativePath(pathInSandbox, sandboxBasePath);
      if (rel == null) {
        throw new SandboxError(
          `EPERM: cannot sudo-delete sandbox root '${path}'`,
          { errno: -1, code: "EPERM", syscall: "rm", path },
        );
      }
      return { root: sandboxBasePath, rel };
    }
    throw new SandboxError(
      `EPERM: sudo delete is only supported in project home and /tmp, not '${path}'`,
      { errno: -1, code: "EPERM", syscall: "rm", path },
    );
  }

  private parseFsMode(mode: number | string): number | null {
    if (typeof mode === "number" && Number.isFinite(mode)) {
      return mode;
    }
    if (typeof mode !== "string") {
      return null;
    }
    const trimmed = mode.trim();
    if (/^[0-7]+$/.test(trimmed)) {
      return parseInt(trimmed, 8);
    }
    if (/^0o[0-7]+$/i.test(trimmed)) {
      return parseInt(trimmed.slice(2), 8);
    }
    return null;
  }

  private async resolveSandboxBasePath(): Promise<string> {
    if (this.rootfsEnabled && this.rootfs) {
      return this.rootfs;
    }
    return this.path;
  }

  private async requireRootfsForAbsolutePath(
    requestedAbsolutePath: string,
  ): Promise<string> {
    if (!this.rootfs) {
      // Backward-compatible mode when no rootfs is configured.
      return this.path;
    }
    if (this.rootfsEnabled) {
      return this.rootfs;
    }
    try {
      const st = await stat(this.rootfs);
      if (st.isDirectory()) {
        this.rootfsEnabled = true;
        return this.rootfs;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "EACCES") {
        // A project with a separate runtime uid: its mounted rootfs is
        // reachable only from inside its own namespace, not from the host.
        throw new Error(
          `files outside HOME (such as '${requestedAbsolutePath}') are not available yet for projects that run with a separate runtime uid`,
        );
      }
      // otherwise handled below
    }
    throw new Error(
      `rootfs is not mounted; cannot access absolute path '${requestedAbsolutePath}'. Start the project and try again.`,
    );
  }

  private async requireScratchForAbsolutePath(
    requestedAbsolutePath: string,
  ): Promise<string> {
    if (!this.scratch) {
      throw new Error(
        `temporary storage is not mounted; cannot access absolute path '${requestedAbsolutePath}'`,
      );
    }
    if (this.scratchEnabled) {
      return this.scratch;
    }
    try {
      const st = await stat(this.scratch);
      if (st.isDirectory()) {
        this.scratchEnabled = true;
        return this.scratch;
      }
    } catch {
      // handled below
    }
    throw new Error(
      `temporary storage is not mounted; cannot access absolute path '${requestedAbsolutePath}'. Start the project and try again.`,
    );
  }

  private async requireSharedScratchForAbsolutePath(
    requestedAbsolutePath: string,
  ): Promise<string> {
    if (!this.sharedScratch) {
      throw new Error(
        `shared scratch is not mounted; cannot access absolute path '${requestedAbsolutePath}'`,
      );
    }
    if (this.sharedScratchEnabled) {
      return this.sharedScratch;
    }
    try {
      const st = await stat(this.sharedScratch);
      if (st.isDirectory()) {
        this.sharedScratchEnabled = true;
        return this.sharedScratch;
      }
    } catch {
      // handled below
    }
    throw new Error(
      `shared scratch is not mounted; cannot access absolute path '${requestedAbsolutePath}'. Start the project and try again.`,
    );
  }

  private async resolvePathInSandbox(path: string): Promise<{
    pathInSandbox: string;
    sandboxBasePath: string;
    absoluteHomeAlias?: string;
    absoluteTempAlias?: "tmp" | "scratch";
  }> {
    // Filesystem RPC paths are POSIX-style project-visible paths on every
    // host OS. Only the final mapping to this.path uses native path joins.
    const resolvedInput = posix.resolve("/", path);
    const isAbsoluteInput = path.startsWith("/");
    const absoluteHomeAlias = isAbsoluteInput
      ? this.resolveHomeAlias(resolvedInput)
      : undefined;
    const isAbsoluteTmpAlias =
      isAbsoluteInput &&
      (resolvedInput == "/tmp" || resolvedInput.startsWith("/tmp/"));
    const isAbsoluteScratchAlias =
      isAbsoluteInput &&
      (resolvedInput == "/scratch" || resolvedInput.startsWith("/scratch/"));
    // Relative paths (and absolute home alias paths) are always interpreted
    // relative to the project home mount `path`, even when rootfs mode is
    // enabled.
    if (!isAbsoluteInput || absoluteHomeAlias) {
      const rel = absoluteHomeAlias
        ? resolvedInput == absoluteHomeAlias
          ? ""
          : resolvedInput.slice(absoluteHomeAlias.length + 1)
        : resolvedInput.slice(1);
      return {
        pathInSandbox: join(this.path, rel),
        sandboxBasePath: this.path,
        absoluteHomeAlias,
        absoluteTempAlias: undefined,
      };
    }

    if (this.scratch && isAbsoluteTmpAlias) {
      const scratchBase =
        await this.requireScratchForAbsolutePath(resolvedInput);
      const prefix = "/tmp";
      const rel =
        resolvedInput == prefix ? "" : resolvedInput.slice(prefix.length + 1);
      return {
        pathInSandbox: join(scratchBase, rel),
        sandboxBasePath: scratchBase,
        absoluteHomeAlias: undefined,
        absoluteTempAlias: "tmp",
      };
    }

    if (this.sharedScratch && isAbsoluteScratchAlias) {
      const sharedScratchBase =
        await this.requireSharedScratchForAbsolutePath(resolvedInput);
      const prefix = "/scratch";
      const rel =
        resolvedInput == prefix ? "" : resolvedInput.slice(prefix.length + 1);
      return {
        pathInSandbox: join(sharedScratchBase, rel),
        sandboxBasePath: sharedScratchBase,
        absoluteHomeAlias: undefined,
        absoluteTempAlias: "scratch",
      };
    }

    if (isAbsoluteScratchAlias) {
      throw new Error(
        "'/scratch' is only available on dedicated project hosts with shared scratch enabled. Use '/tmp' for per-project temporary storage.",
      );
    }

    const rootBase = await this.requireRootfsForAbsolutePath(resolvedInput);

    // Other absolute paths are interpreted from rootfs mount.
    return {
      pathInSandbox: join(rootBase, resolvedInput),
      sandboxBasePath: rootBase,
      absoluteHomeAlias: undefined,
      absoluteTempAlias: undefined,
    };
  }

  private toSandboxRelativePath(
    absPath: string,
    basePath: string,
    compareBasePath: string = basePath,
  ): string {
    if (absPath == compareBasePath || absPath == basePath) {
      return basePath == this.path ? "" : "/";
    }
    const nativeRelative =
      relativePathWithin(absPath, compareBasePath) ??
      relativePathWithin(absPath, basePath);
    if (nativeRelative == null) return absPath;
    const rel = nativeRelative.split(nodePath.sep).join("/");
    return basePath == this.path ? rel : `/${rel}`;
  }

  private assertWritable = (path: string) => {
    if (this.readonly) {
      throw new SandboxError(
        `EACCES: permission denied -- read only filesystem, open '${path}'`,
        { errno: -13, code: "EACCES", syscall: "open", path },
      );
    }
  };

  private assertSafeModeLinkPolicy(
    kind: "link" | "symlink",
    path: string,
  ): void {
    if (this.unsafeMode) {
      return;
    }
    const allowed =
      kind === "link" ? this.allowSafeModeHardlink : this.allowSafeModeSymlink;
    if (allowed) {
      return;
    }
    throw new SandboxError(
      `EPERM: operation not permitted in safe mode, ${kind} '${path}'`,
      { errno: -1, code: "EPERM", syscall: kind, path },
    );
  }

  safeAbsPaths = async (path: string[] | string): Promise<string[]> => {
    return await Promise.all(
      (typeof path == "string" ? [path] : path).map(this.safeAbsPath),
    );
  };

  private resolveSandboxPath = async (path: string): Promise<string> => {
    return await this.safeAbsPath(path);
  };

  private toSyncIdentityPath = ({
    pathInSandbox,
    sandboxBasePath,
    absoluteHomeAlias,
    absoluteTempAlias,
    compareBasePath,
  }: {
    pathInSandbox: string;
    sandboxBasePath: string;
    absoluteHomeAlias?: string;
    absoluteTempAlias?: "tmp" | "scratch";
    compareBasePath?: string;
  }): string => {
    const rel = this.toSandboxRelativePath(
      pathInSandbox,
      sandboxBasePath,
      compareBasePath,
    );
    if (absoluteHomeAlias) {
      if (rel === "") {
        return absoluteHomeAlias;
      }
      return rel.startsWith("/")
        ? `${absoluteHomeAlias}${rel}`
        : `${absoluteHomeAlias}/${rel}`;
    }
    if (absoluteTempAlias) {
      const prefix = absoluteTempAlias === "scratch" ? "/scratch" : "/tmp";
      if (rel === "" || rel === "/") {
        return prefix;
      }
      return rel.startsWith("/")
        ? `${prefix}/${rel.slice(1)}`
        : `${prefix}/${rel}`;
    }
    return rel;
  };

  canonicalSyncFsPath = async (path: string): Promise<string> => {
    const { pathInSandbox, sandboxBasePath } =
      await this.resolvePathInSandbox(path);
    const compareBase = this.unsafeMode
      ? undefined
      : await this.resolveSandboxBasePathForComparison(sandboxBasePath);
    const suffix: string[] = [];
    let candidate = pathInSandbox;
    while (true) {
      try {
        const resolved = await realpath(candidate);
        if (
          compareBase != null &&
          !this.isInsideSandbox(resolved, compareBase)
        ) {
          throw Error(
            `realpath of '${path}' resolves to a path outside of sandbox`,
          );
        }
        // This path is consumed by backend sync-fs watchers/reconcile logic,
        // which runs on the host and must read/watch the mounted host path,
        // not the sandbox-visible alias such as /tmp/foo inside rootfs mode.
        const canonicalOnHost =
          suffix.length === 0 ? resolved : join(resolved, ...suffix);
        return canonicalOnHost;
      } catch (err: any) {
        if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") {
          throw err;
        }
      }
      const parent = dirname(candidate);
      if (parent === candidate) {
        return pathInSandbox;
      }
      suffix.unshift(basename(candidate));
      candidate = parent;
    }
  };

  canonicalSyncIdentityPath = async (path: string): Promise<string> => {
    const {
      pathInSandbox,
      sandboxBasePath,
      absoluteHomeAlias,
      absoluteTempAlias,
    } = await this.resolvePathInSandbox(path);
    const compareBase = this.unsafeMode
      ? undefined
      : await this.resolveSandboxBasePathForComparison(sandboxBasePath);
    const suffix: string[] = [];
    let candidate = pathInSandbox;
    while (true) {
      try {
        const resolved = await realpath(candidate);
        if (
          compareBase != null &&
          !this.isInsideSandbox(resolved, compareBase)
        ) {
          throw Error(
            `realpath of '${path}' resolves to a path outside of sandbox`,
          );
        }
        const canonicalInSandbox =
          suffix.length === 0 ? resolved : join(resolved, ...suffix);
        return this.toSyncIdentityPath({
          pathInSandbox: canonicalInSandbox,
          sandboxBasePath,
          absoluteHomeAlias,
          absoluteTempAlias,
          compareBasePath: compareBase ?? sandboxBasePath,
        });
      } catch (err: any) {
        if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") {
          throw err;
        }
      }
      const parent = dirname(candidate);
      if (parent === candidate) {
        return this.toSyncIdentityPath({
          pathInSandbox,
          sandboxBasePath,
          absoluteHomeAlias,
          absoluteTempAlias,
          compareBasePath: compareBase ?? sandboxBasePath,
        });
      }
      suffix.unshift(basename(candidate));
      candidate = parent;
    }
  };

  private resolveWritableSandboxPath = async (
    path: string,
  ): Promise<string> => {
    this.assertWritable(path);
    return await this.resolveSandboxPath(path);
  };

  private resolveWritableSandboxPaths = async (
    path: string | string[],
  ): Promise<string[]> => {
    const paths = typeof path == "string" ? [path] : path;
    for (const p of paths) {
      this.assertWritable(p);
    }
    return await this.safeAbsPaths(paths);
  };

  private resolveReadWriteSandboxPaths = async (
    src: string,
    dest: string,
  ): Promise<[string, string]> => {
    this.assertWritable(dest);
    const [srcPath, destPath] = await this.safeAbsPaths([src, dest]);
    return [srcPath, destPath];
  };

  private verifySameInode = async (
    path: string,
    absPath: string,
  ): Promise<void> => {
    if (this.unsafeMode) {
      return;
    }
    // Symlink path operations (rename/unlink) act on the link itself, while
    // open() resolves to the target. Skip inode pinning for links.
    const lst = await lstat(absPath);
    if (lst.isSymbolicLink()) {
      return;
    }
    const { handle } = await this.openVerifiedHandle({
      path,
      flags: constants.O_RDONLY,
    });
    try {
      const [fdStat, pathStat] = await Promise.all([
        handle.stat(),
        stat(absPath),
      ]);
      if (fdStat.dev !== pathStat.dev || fdStat.ino !== pathStat.ino) {
        const err: NodeJS.ErrnoException = new Error(
          `Path changed during operation: '${path}'`,
        );
        err.code = "ESTALE";
        err.path = path;
        throw err;
      }
    } finally {
      await handle.close();
    }
  };

  private preflightExistingSource = async (
    path: string,
    absPath: string,
  ): Promise<void> => {
    try {
      await this.verifySameInode(path, absPath);
    } catch (err: any) {
      if (err?.code === "ENOENT") {
        return;
      }
      throw err;
    }
  };

  private verifyExistingAncestorInSandbox = async (
    path: string,
  ): Promise<void> => {
    if (this.unsafeMode) {
      return;
    }
    let ancestor = dirname(path);
    while (ancestor && ancestor !== "." && ancestor !== "/") {
      try {
        const { handle } = await this.openVerifiedHandle({
          path: ancestor,
          flags: constants.O_RDONLY,
        });
        await handle.close();
        return;
      } catch (err: any) {
        if (err?.code === "ENOENT") {
          const next = dirname(ancestor);
          if (next === ancestor) {
            break;
          }
          ancestor = next;
          continue;
        }
        throw err;
      }
    }
    // No folder on the path exists: then the sandbox's own base must, or a
    // recursive create would make it (and the folders above it).  A sandbox
    // whose home was deleted (a project archived or moved) fails closed.
    const { sandboxBasePath } = await this.resolvePathInSandbox(path);
    if (!(await exists(sandboxBasePath))) {
      throw new SandboxError(
        `ENOENT: the sandbox root no longer exists, '${path}'`,
        { errno: -2, code: "ENOENT", syscall: "mkdir", path },
      );
    }
  };

  private isInsideSandbox = (
    candidatePath: string,
    sandboxBasePath: string,
  ): boolean => {
    return relativePathWithin(candidatePath, sandboxBasePath) != null;
  };

  private resolveSandboxBasePathForComparison = async (
    sandboxBasePath: string,
  ): Promise<string> => {
    const cached = this.sandboxBasePathCache.get(sandboxBasePath);
    if (cached != null) {
      return cached;
    }
    let resolved = sandboxBasePath;
    try {
      resolved = await realpath(sandboxBasePath);
    } catch {
      // Keep the original path if we cannot canonicalize.
    }
    this.sandboxBasePathCache.set(sandboxBasePath, resolved);
    return resolved;
  };

  private ensureFdInSandbox = async (
    fd: number,
    sandboxBasePath: string,
    path: string,
  ): Promise<void> => {
    if (this.unsafeMode || process.platform !== "linux") {
      return;
    }
    // Verify the actual opened inode is still inside the sandbox boundary.
    // This closes the TOCTOU window between path validation and read/write.
    const resolved = await realpath(`/proc/self/fd/${fd}`);
    const compareBase =
      await this.resolveSandboxBasePathForComparison(sandboxBasePath);
    if (!this.isInsideSandbox(resolved, compareBase)) {
      throw Error(
        `realpath of '${path}' resolves to a path outside of sandbox`,
      );
    }
  };

  private ensureHandleMatchesPath = async (
    handle: Awaited<ReturnType<typeof open>>,
    pathInSandbox: string,
    sandboxBasePath: string,
    path: string,
  ): Promise<void> => {
    if (this.unsafeMode) {
      return;
    }
    let fdStat;
    let pathStat;
    try {
      [fdStat, pathStat] = await Promise.all([
        handle.stat(),
        stat(pathInSandbox),
      ]);
    } catch (err: any) {
      if (err?.code === "ENOENT") {
        const stale: NodeJS.ErrnoException = new Error(
          `Path changed during operation: '${path}'`,
        );
        stale.code = "ESTALE";
        stale.path = path;
        throw stale;
      }
      throw err;
    }
    if (fdStat.dev !== pathStat.dev || fdStat.ino !== pathStat.ino) {
      const stale: NodeJS.ErrnoException = new Error(
        `Path changed during operation: '${path}'`,
      );
      stale.code = "ESTALE";
      stale.path = path;
      throw stale;
    }
    const resolved = await realpath(pathInSandbox);
    const compareBase =
      await this.resolveSandboxBasePathForComparison(sandboxBasePath);
    if (!this.isInsideSandbox(resolved, compareBase)) {
      throw Error(
        `realpath of '${path}' resolves to a path outside of sandbox`,
      );
    }
  };

  // Reject FIFOs, sockets and device nodes. Regular files and directories pass;
  // the caller's next operation yields the natural error (e.g. EISDIR).
  private assertNotSpecialFile = async (
    handle: Awaited<ReturnType<typeof open>>,
    path: string,
    code: "EINVAL" | "EACCES",
  ): Promise<void> => {
    const st = await handle.stat();
    if (!st.isFile() && !st.isDirectory()) {
      const reason =
        code === "EACCES" ? "regular file required" : "unsupported file type";
      const err: NodeJS.ErrnoException = new Error(
        `${code}: ${reason}, open '${path}'`,
      );
      err.code = code;
      err.path = path;
      throw err;
    }
  };

  private openVerifiedHandle = async ({
    path,
    flags,
    mode,
    verify = true,
    specialFileCode = "EINVAL",
  }: {
    path: string;
    flags: number;
    mode?: number;
    verify?: boolean;
    specialFileCode?: "EINVAL" | "EACCES";
  }): Promise<{
    handle: Awaited<ReturnType<typeof open>>;
    pathInSandbox: string;
    sandboxBasePath: string;
    absoluteHomeAlias?: string;
    absoluteTempAlias?: "tmp" | "scratch";
  }> => {
    if (verify) {
      // Pre-open path check blocks obvious symlink escapes for existing paths,
      // while still allowing create paths that currently do not exist.
      await this.safeAbsPath(path);
    }
    const {
      pathInSandbox,
      sandboxBasePath,
      absoluteHomeAlias,
      absoluteTempAlias,
    } = await this.resolvePathInSandbox(path);
    // A project user can put a FIFO at any sandbox path. A blocking open of it
    // never returns and pins one of the libuv workers shared by every project
    // in this process. O_NONBLOCK returns immediately (ENXIO for a write-only
    // open without a reader); special files are then rejected by type. It is a
    // no-op for regular files and directories.
    const handle = await open(
      pathInSandbox,
      this.unsafeMode ? flags : flags | constants.O_NONBLOCK,
      mode,
    );
    try {
      if (!this.unsafeMode) {
        await this.assertNotSpecialFile(handle, path, specialFileCode);
      }
      if (verify) {
        await this.ensureFdInSandbox(handle.fd, sandboxBasePath, path);
        await this.ensureHandleMatchesPath(
          handle,
          pathInSandbox,
          sandboxBasePath,
          path,
        );
      }
    } catch (err) {
      try {
        await handle.close();
      } catch {}
      throw err;
    }
    return {
      handle,
      pathInSandbox,
      sandboxBasePath,
      absoluteHomeAlias,
      absoluteTempAlias,
    };
  };

  private canonicalIdentityForOpenedHandle = async ({
    handle,
    pathInSandbox,
    sandboxBasePath,
    absoluteHomeAlias,
    absoluteTempAlias,
  }: Awaited<ReturnType<typeof this.openVerifiedHandle>>): Promise<string> => {
    const openedPath =
      process.platform === "linux"
        ? await realpath(`/proc/self/fd/${handle.fd}`)
        : await realpath(pathInSandbox);
    const compareBase = this.unsafeMode
      ? sandboxBasePath
      : await this.resolveSandboxBasePathForComparison(sandboxBasePath);
    return this.toSyncIdentityPath({
      pathInSandbox: openedPath,
      sandboxBasePath,
      absoluteHomeAlias,
      absoluteTempAlias,
      compareBasePath: compareBase,
    });
  };

  // The trusted base directory (home, rootfs or scratch) that `path` belongs
  // to, and the path relative to it. For host code that does its own
  // descriptor-anchored operations beneath that base (see
  // project-host/beneath-copy.ts); nothing on disk is consulted, so a symlink
  // in the path is left for those operations to refuse.
  resolveAnchoredPath = async (
    path: string,
  ): Promise<{ root: string; path: string }> => {
    const { pathInSandbox, sandboxBasePath } =
      await this.resolvePathInSandbox(path);
    const rel = relativePathWithin(pathInSandbox, sandboxBasePath);
    if (rel == null) {
      throw Error(`'${path}' is outside of the sandbox`);
    }
    return { root: sandboxBasePath, path: rel };
  };

  // G6: every single-path mutation holds a lock on each host path it touches
  // (see path-lock.ts for the list and what is not covered).  Keys are the
  // lexical path and, when it differs, the path with symlinks resolved, so a
  // symlink alias of a file (or of a folder above it) takes the same lock.
  private withMutationLocks = async <T>(
    paths: string[],
    fn: () => Promise<T>,
  ): Promise<T> => {
    const keys = (
      await Promise.all(
        paths.map(async (path) => {
          const lexical = (await this.resolvePathInSandbox(path)).pathInSandbox;
          return [lexical, await resolvedLockKey(lexical)];
        }),
      )
    ).flat();
    return await withPathLocks(keys, fn);
  };

  safeAbsPath = async (path: string): Promise<string> => {
    if (typeof path != "string") {
      throw Error(`path must be a string but is of type ${typeof path}`);
    }
    const { sandboxBasePath, pathInSandbox } =
      await this.resolvePathInSandbox(path);
    if (this.unsafeMode) {
      // not secure -- just convenient.
      return pathInSandbox;
    }
    // However, there is still one threat, which is that it could
    // be a path to an existing link that goes out of the sandbox. So
    // we resolve to the realpath:
    try {
      const p = await realpath(pathInSandbox);
      const compareBase =
        await this.resolveSandboxBasePathForComparison(sandboxBasePath);
      if (!this.isInsideSandbox(p, compareBase)) {
        throw Error(
          `realpath of '${path}' resolves to a path outside of sandbox`,
        );
      }
      // don't return the result of calling realpath -- what's important is
      // their path's realpath is in the sandbox.
      return pathInSandbox;
    } catch (err) {
      if (err.code == "ENOENT") {
        return pathInSandbox;
      } else {
        throw err;
      }
    }
  };

  appendFile = async (path: string, data: string | Buffer, encoding?) =>
    await this.withMutationLocks([path], () =>
      this.appendFileUnlocked(path, data, encoding),
    );

  private appendFileUnlocked = async (
    path: string,
    data: string | Buffer,
    encoding?,
  ) => {
    this.assertWritable(path);
    const openWriteFd = await this.openAt2WriteWithRetry({
      path,
      create: true,
      truncate: false,
      append: true,
      mode: 0o666,
    });
    if (openWriteFd != null) {
      try {
        await writeFileByFd(openWriteFd, data, encoding);
        return;
      } finally {
        try {
          await closeFd(openWriteFd);
        } catch {}
      }
    }
    const { handle } = await this.openVerifiedHandle({
      path,
      flags: constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT,
    });
    try {
      return await handle.appendFile(data as any, encoding);
    } finally {
      await handle.close();
    }
  };

  chmod = async (path: string, mode: string | number) => {
    this.assertWritable(path);
    await this.safeAbsPath(path);
    const openAt2Target = await this.getOpenAt2PathTarget(path);
    const modeNum = this.parseFsMode(mode);
    if (openAt2Target != null && modeNum != null) {
      try {
        openAt2Target.root.chmod(openAt2Target.rel, modeNum);
        return;
      } catch (err) {
        this.throwOpenAt2PathError(path, err);
      }
    }
    const { handle } = await this.openVerifiedHandle({
      path,
      flags: constants.O_RDONLY,
    });
    try {
      await handle.chmod(mode);
    } finally {
      await handle.close();
    }
  };

  constants = async (): Promise<{ [key: string]: number }> => {
    return constants;
  };

  copyFile = async (src: string, dest: string) =>
    await this.withMutationLocks([dest], () =>
      this.copyFileUnlocked(src, dest),
    );

  private copyFileUnlocked = async (src: string, dest: string) => {
    this.assertWritable(dest);
    await Promise.all([this.safeAbsPath(src), this.safeAbsPath(dest)]);
    const openAt2Target = await this.getOpenAt2DualPathTarget(src, dest);
    if (openAt2Target != null) {
      try {
        await runNativeFsTask(() =>
          Promise.resolve(
            openAt2Target.root.copyFile(
              openAt2Target.srcRel,
              openAt2Target.destRel,
            ),
          ),
        );
        return;
      } catch (err) {
        this.throwOpenAt2PathError(src, err);
      }
    }

    const [, destPath] = await this.resolveReadWriteSandboxPaths(src, dest);
    const opened = await this.openVerifiedHandle({
      path: src,
      flags: constants.O_RDONLY,
    });
    const sourceHandle = opened.handle;
    try {
      const sourceStat = await sourceHandle.stat();
      // Avoid self-copy corruption if source and destination resolve to the
      // same inode.
      try {
        const destStat = await stat(destPath);
        if (
          sourceStat.dev === destStat.dev &&
          sourceStat.ino === destStat.ino
        ) {
          const err: NodeJS.ErrnoException = new Error(
            `Source and destination must not be the same file: '${src}'`,
          );
          err.code = "EINVAL";
          err.path = dest;
          throw err;
        }
      } catch (err: any) {
        if (err?.code !== "ENOENT") {
          throw err;
        }
      }
      const data = await sourceHandle.readFile();
      // (copyFile already holds dest's lock)
      await this.writeFileUnlocked(dest, data);
      try {
        // Through the sandbox, not path-based chmod: a symlink swapped in at
        // dest must not redirect the mode change outside the sandbox.
        await this.chmod(dest, sourceStat.mode & 0o7777);
      } catch {
        // best-effort metadata parity with fs.copyFile behavior
      }
    } finally {
      await sourceHandle.close();
    }
  };

  private cpDirectoryRequiresRecursiveError = (
    src: string,
    dest: string,
  ): NodeJS.ErrnoException => {
    const err: NodeJS.ErrnoException = new Error(
      `EISDIR: recursive option is required to copy a directory: '${src}' -> '${dest}'`,
    );
    err.code = "EISDIR";
    err.path = src;
    return err;
  };

  private cpUnsupportedTypeError = (src: string): NodeJS.ErrnoException => {
    const err: NodeJS.ErrnoException = new Error(
      `Unsupported source file type for cp in safe mode: '${src}'`,
    );
    err.code = "EINVAL";
    err.path = src;
    return err;
  };

  private cpDestNotDirectoryError = (
    src: string,
    dest: string,
  ): NodeJS.ErrnoException => {
    const err: NodeJS.ErrnoException = new Error(
      `ENOTDIR: destination is not a directory for copy: '${src}' -> '${dest}'`,
    );
    err.code = "ENOTDIR";
    err.path = dest;
    return err;
  };

  private cpFileToDirectoryError = (
    src: string,
    dest: string,
  ): NodeJS.ErrnoException => {
    const err: NodeJS.ErrnoException = new Error(
      `Cannot overwrite directory '${dest}' with non-directory '${src}'`,
    );
    err.code = "ERR_FS_CP_NON_DIR_TO_DIR";
    err.path = dest;
    return err;
  };

  private cpSameFileError = (
    src: string,
    dest: string,
  ): NodeJS.ErrnoException => {
    const err: NodeJS.ErrnoException = new Error(
      `Invalid src or dest: cp returned EINVAL (src and dest cannot be the same) '${src}' -> '${dest}'`,
    );
    err.code = "ERR_FS_CP_EINVAL";
    err.path = dest;
    return err;
  };

  private cpSafeSymlink = async (
    source: string,
    dest: string,
    options?: CopyOptions,
  ): Promise<void> => {
    const target = await this.readlink(source);
    const force = options?.force ?? true;
    const openAt2Target = await this.getOpenAt2PathTarget(dest);
    if (
      openAt2Target != null &&
      typeof openAt2Target.root.symlink === "function"
    ) {
      const create = () =>
        openAt2Target.root.symlink!(target, openAt2Target.rel);
      try {
        create();
        return;
      } catch (err: any) {
        if (this.parseOpenAt2Error(err).code !== "EEXIST") {
          this.throwOpenAt2PathError(dest, err);
        }
      }
      if (!force) {
        if (options?.errorOnExist) {
          const err: NodeJS.ErrnoException = new Error(
            "SystemError [ERR_FS_CP_EEXIST]: Target already exists",
          );
          err.code = "ERR_FS_CP_EEXIST";
          err.path = dest;
          throw err;
        }
        return;
      }
      try {
        openAt2Target.root.unlink(openAt2Target.rel);
        create();
        return;
      } catch (err) {
        this.throwOpenAt2PathError(dest, err);
      }
    }

    const destPath = await this.resolveWritableSandboxPath(dest);
    try {
      await lstat(destPath);
      if (!force) {
        if (options?.errorOnExist) {
          const err: NodeJS.ErrnoException = new Error(
            "SystemError [ERR_FS_CP_EEXIST]: Target already exists",
          );
          err.code = "ERR_FS_CP_EEXIST";
          err.path = dest;
          throw err;
        }
        return;
      }
      await unlink(destPath);
    } catch (err: any) {
      if (err?.code !== "ENOENT") {
        throw err;
      }
    }
    await symlink(target, destPath);
  };

  private cpSafeFile = async (
    source: string,
    dest: string,
    options?: CopyOptions,
  ): Promise<void> => {
    if (options?.force ?? true) {
      await this.copyFile(source, dest);
      return;
    }

    const sourceStat = await this.stat(source);
    try {
      const destStat = await this.lstat(dest);
      if (sourceStat.dev === destStat.dev && sourceStat.ino === destStat.ino) {
        throw this.cpSameFileError(source, dest);
      }
      if (destStat.isDirectory()) {
        throw this.cpFileToDirectoryError(source, dest);
      }
      if (options?.errorOnExist) {
        const err: NodeJS.ErrnoException = new Error(
          "SystemError [ERR_FS_CP_EEXIST]: Target already exists",
        );
        err.code = "ERR_FS_CP_EEXIST";
        err.path = dest;
        throw err;
      }
      return;
    } catch (err: any) {
      if (err?.code !== "ENOENT") {
        throw err;
      }
    }

    const target = await this.getOpenAt2DualPathTarget(source, dest);
    if (target == null || typeof target.root.copyFileNoReplace !== "function") {
      const err: NodeJS.ErrnoException = new Error(
        "atomic no-replace copy is not supported",
      );
      err.code = "ENOTSUP";
      err.path = dest;
      throw err;
    }

    try {
      await runNativeFsTask(() =>
        Promise.resolve(
          target.root.copyFileNoReplace(target.srcRel, target.destRel),
        ),
      );
      return;
    } catch (err) {
      if (this.parseOpenAt2Error(err).code !== "EEXIST") {
        this.throwOpenAt2PathError(dest, err);
      }
    }

    try {
      const destStat = await this.lstat(dest);
      if (sourceStat.dev === destStat.dev && sourceStat.ino === destStat.ino) {
        throw this.cpSameFileError(source, dest);
      }
      if (destStat.isDirectory()) {
        throw this.cpFileToDirectoryError(source, dest);
      }
    } catch (statErr: any) {
      if (statErr?.code !== "ENOENT") {
        throw statErr;
      }
    }

    if (options?.errorOnExist) {
      const existsErr: NodeJS.ErrnoException = new Error(
        "SystemError [ERR_FS_CP_EEXIST]: Target already exists",
      );
      existsErr.code = "ERR_FS_CP_EEXIST";
      existsErr.path = dest;
      throw existsErr;
    }
  };

  private cpSafeDirectoryRecursive = async (
    sourceDir: string,
    destDir: string,
    options?: CopyOptions,
  ): Promise<void> => {
    try {
      const destStat = await this.stat(destDir);
      if (!destStat.isDirectory()) {
        throw this.cpDestNotDirectoryError(sourceDir, destDir);
      }
    } catch (err: any) {
      if (err?.code !== "ENOENT") {
        throw err;
      }
      await this.mkdir(destDir, { recursive: true });
    }

    const entries = (await this.readdir(sourceDir)) as string[];
    for (const name of entries) {
      const childSource = join(sourceDir, name);
      const childDest = join(destDir, name);
      const childStat = options?.dereference
        ? await this.stat(childSource)
        : await this.lstat(childSource);
      if (childStat.isDirectory()) {
        await this.cpSafeDirectoryRecursive(childSource, childDest, options);
      } else if (childStat.isFile()) {
        await this.cpSafeFile(childSource, childDest, options);
      } else if (childStat.isSymbolicLink() && !options?.dereference) {
        await this.cpSafeSymlink(childSource, childDest, options);
      } else {
        throw this.cpUnsupportedTypeError(childSource);
      }
    }
  };

  // Unsafe mode only: copy a regular file without ever replacing what is at
  // the destination. COPYFILE_EXCL opens the destination with O_CREAT|O_EXCL,
  // so any existing entry, including a dangling symlink, makes it fail.
  private copyFileNoReplaceUnsafe = async (
    srcPath: string,
    destInput: string,
    destPath: string,
    { errorOnExist }: { errorOnExist: boolean },
  ): Promise<boolean> =>
    // true if the file was created, false if an existing entry was skipped
    await this.withMutationLocks([destInput], async () => {
      try {
        await copyFileNode(srcPath, destPath, constants.COPYFILE_EXCL);
        return true;
      } catch (err: any) {
        if (err?.code !== "EEXIST") throw err;
        if (!errorOnExist) return false;
        const e: NodeJS.ErrnoException = new Error(
          "SystemError [ERR_FS_CP_EEXIST]: Target already exists",
        );
        e.code = "ERR_FS_CP_EEXIST";
        e.path = destInput;
        throw e;
      }
    });

  // Unsafe mode: node's cp with dereference and force:false merges a
  // directory by writing each file through whatever is at the destination,
  // including a dangling symlink, which creates that symlink's target. Such
  // recursive merges are done here instead: only real destination
  // directories are merged into, and each file is created with an exclusive
  // create, so an entry that exists when it is created is never replaced.
  // (This is per entry; it is not atomic against concurrent changes to the
  // destination tree.) Other cp options are not supported on this path.
  // New directories are created 0700 and get the source's mode after their
  // children are copied, so a copy that fails partway can leave directories
  // it created at 0700.
  private isDereferencedNoReplaceMerge = async (
    srcPath: string,
    options?: CopyOptions,
  ): Promise<boolean> => {
    if (
      !options?.recursive ||
      !options?.dereference ||
      options?.force !== false
    ) {
      // without recursive, node's cp raises ERR_FS_EISDIR for a directory
      return false;
    }
    return (await stat(srcPath)).isDirectory();
  };

  private cpMergeNoReplaceUnsafe = async (
    srcAbs: string,
    destAbs: string,
    destInput: string,
    opts: { errorOnExist: boolean; preserveTimestamps: boolean },
  ): Promise<void> => {
    // Check before creating anything, including the parent directories:
    // cp("d", "d/a/b") must not create d/a inside the source.
    if ((await stat(srcAbs)).isDirectory()) {
      await assertNotCopyIntoSelf(srcAbs, destAbs, destInput);
    }
    // like node's cp, create the destination's parent directories
    await mkdir(dirname(destAbs), { recursive: true });
    await this.cpMergeNoReplaceUnsafeWalk(
      srcAbs,
      destAbs,
      destInput,
      opts,
      new Set(),
    );
  };

  private cpMergeNoReplaceUnsafeWalk = async (
    srcAbs: string,
    destAbs: string,
    destInput: string,
    opts: { errorOnExist: boolean; preserveTimestamps: boolean },
    ancestors: Set<string>,
  ): Promise<void> => {
    const srcStat = await stat(srcAbs); // dereference: follow source links
    if (srcStat.isDirectory()) {
      const id = `${srcStat.dev}:${srcStat.ino}`;
      if (ancestors.has(id)) {
        const e: NodeJS.ErrnoException = new Error(
          `cannot copy a directory into itself (symlink cycle at '${srcAbs}')`,
        );
        e.code = "ELOOP";
        throw e;
      }
      // Refuse to copy a directory into itself or one of its descendants
      // (also via source links), before creating anything: the walk would
      // read its own output without bound, since each new directory is a
      // new inode.
      await assertNotCopyIntoSelf(srcAbs, destAbs, destInput);
      let destStat;
      try {
        destStat = await lstat(destAbs);
      } catch (err: any) {
        if (err?.code !== "ENOENT") throw err;
      }
      let created = false;
      if (destStat == null) {
        // owner-writable while the children are copied; the source's mode
        // is applied at the end (so read-only directories work)
        await mkdir(destAbs, { mode: 0o700 });
        created = true;
      } else if (!destStat.isDirectory()) {
        // a file or a symlink (even to a directory) is never merged into
        if (opts.errorOnExist) {
          const e: NodeJS.ErrnoException = new Error(
            "SystemError [ERR_FS_CP_EEXIST]: Target already exists",
          );
          e.code = "ERR_FS_CP_EEXIST";
          e.path = destInput;
          throw e;
        }
        return;
      }
      const inner = new Set(ancestors).add(id);
      for (const name of await readdir(srcAbs)) {
        await this.cpMergeNoReplaceUnsafeWalk(
          join(srcAbs, name),
          join(destAbs, name),
          join(destInput, name),
          opts,
          inner,
        );
      }
      if (created) {
        if (opts.preserveTimestamps) {
          await utimes(destAbs, srcStat.atime, srcStat.mtime);
        }
        await chmodNode(destAbs, srcStat.mode & 0o7777);
      }
      return;
    }
    if (srcStat.isFile()) {
      const created = await this.copyFileNoReplaceUnsafe(
        srcAbs,
        destInput,
        destAbs,
        opts,
      );
      if (created && opts.preserveTimestamps) {
        // lutimes: never follow a link someone put there meanwhile
        await lutimes(destAbs, srcStat.atime, srcStat.mtime);
      }
      return;
    }
    const e: NodeJS.ErrnoException = new Error(
      `cannot copy special file '${srcAbs}'`,
    );
    e.code = "ERR_FS_CP_UNKNOWN";
    throw e;
  };

  private cpSafeOne = async (
    source: string,
    sourceAbs: string,
    destInput: string,
    options?: CopyOptions,
  ): Promise<void> => {
    const sourceStat = options?.dereference
      ? await this.stat(source)
      : await this.lstat(source);
    if (sourceStat.isFile()) {
      await this.cpSafeFile(source, destInput, options);
      return;
    }
    if (sourceStat.isDirectory()) {
      if (!options?.recursive) {
        throw this.cpDirectoryRequiresRecursiveError(source, destInput);
      }
      await this.cpSafeDirectoryRecursive(source, destInput, options);
      return;
    }
    if (sourceStat.isSymbolicLink() && !options?.dereference) {
      await this.cpSafeSymlink(source, destInput, options);
      return;
    }
    throw this.cpUnsupportedTypeError(sourceAbs);
  };

  cp = async (src: string | string[], dest: string, options?: CopyOptions) => {
    const destInput = dest;
    const destPath = await this.resolveWritableSandboxPath(destInput);
    const srcInput = typeof src == "string" ? [src] : src;
    const v = await this.safeAbsPaths(srcInput);

    if (this.unsafeMode && !options?.reflink) {
      // A no-replace dereferenced merge into the source itself must fail
      // before anything is created, including the containing directory
      // created just below.
      for (const srcPath of v) {
        if (await this.isDereferencedNoReplaceMerge(srcPath, options)) {
          const [targetAbs, targetInput] =
            typeof src == "string"
              ? [destPath, destInput]
              : [
                  join(destPath, basename(srcPath)),
                  join(destInput, basename(srcPath)),
                ];
          await assertNotCopyIntoSelf(srcPath, targetAbs, targetInput);
        }
      }
    }

    // ensure containing directory of destination exists -- node cp doesn't
    // do this but for cocalc this is very convenient and saves some network
    // round trips.
    const destInputDir = dirname(destInput);
    if (
      destInputDir !== "." &&
      destInputDir !== "/" &&
      !(await this.exists(destInputDir))
    ) {
      await this.mkdir(destInputDir, { recursive: true });
    }

    if (!this.unsafeMode) {
      for (let i = 0; i < v.length; i++) {
        const source = srcInput[i];
        const srcPath = v[i];
        const target =
          typeof src == "string"
            ? destInput
            : join(destInput, basename(srcPath));
        await this.cpSafeOne(source, srcPath, target, options);
      }
      return;
    }

    if (!options?.reflink) {
      // can use node cp:
      for (let i = 0; i < v.length; i++) {
        const srcPath = v[i];
        const source = srcInput[i];
        if (typeof src == "string") {
          const st = await lstat(srcPath);
          // with dereference, a symlink to a regular file is copied as that
          // file, so it must take the same no-replace path
          const isFileSource =
            st.isFile() ||
            (!!options?.dereference &&
              st.isSymbolicLink() &&
              (await stat(srcPath)).isFile());
          if (isFileSource && options?.force === false) {
            // node semantics for force:false (never replace an existing
            // entry, incl. a dangling symlink; errorOnExist throws).
            await this.copyFileNoReplaceUnsafe(srcPath, destInput, destPath, {
              errorOnExist: !!options?.errorOnExist,
            });
          } else if (st.isFile()) {
            await this.copyFile(source, destInput);
          } else if (
            await this.isDereferencedNoReplaceMerge(srcPath, options)
          ) {
            await this.cpMergeNoReplaceUnsafe(srcPath, destPath, destInput, {
              errorOnExist: !!options?.errorOnExist,
              preserveTimestamps: !!options?.preserveTimestamps,
            });
          } else {
            await cp(srcPath, destPath, options);
          }
        } else {
          // copying multiple files to a directory
          const target = join(destInput, basename(srcPath));
          const st = await lstat(srcPath);
          if (st.isFile()) {
            await this.copyFile(source, target);
          } else if (
            await this.isDereferencedNoReplaceMerge(srcPath, options)
          ) {
            await this.cpMergeNoReplaceUnsafe(
              srcPath,
              join(destPath, basename(srcPath)),
              target,
              {
                errorOnExist: !!options?.errorOnExist,
                preserveTimestamps: !!options?.preserveTimestamps,
              },
            );
          } else {
            await cp(srcPath, join(destPath, basename(srcPath)), options);
          }
        }
      }
    } else {
      // /usr/bin/cp.  NOte that behavior depends on string versus string[],
      // so we pass the absolute paths v in that way.
      await cpExec(
        typeof src == "string" ? v[0] : v,
        destPath,
        capTimeout(options, MAX_TIMEOUT),
      );
    }
  };

  exists = async (path: string) => {
    return await exists(await this.resolveSandboxPath(path));
  };

  find = async (path: string, options?: FindOptions): Promise<ExecOutput> => {
    return await find(
      await this.resolveSandboxPath(path),
      capTimeout(options, MAX_TIMEOUT),
    );
  };

  getListing = async (
    path: string,
  ): Promise<{ files: Files; truncated?: boolean }> => {
    return await getListing(await this.resolveSandboxPath(path));
  };

  // find files
  fd = async (path: string, options?: FdOptions): Promise<ExecOutput> => {
    return await fd(
      await this.resolveSandboxPath(path),
      capTimeout(options, MAX_TIMEOUT),
    );
  };

  // disk usage
  dust = async (path: string, options?: DustOptions): Promise<ExecOutput> => {
    return await dust(
      await this.resolveSandboxPath(path),
      // dust reasonably takes longer than the other commands and is used less,
      // so for now we give it more breathing room.
      capTimeout(options, 4 * MAX_TIMEOUT),
    );
  };

  du = async (path: string, options?: DuOptions): Promise<ExecOutput> => {
    return await du(
      await this.resolveSandboxPath(path),
      capTimeout(options, MAX_TIMEOUT),
    );
  };

  // compression
  ouch = async (
    args: string[],
    _options?: OuchOptions,
  ): Promise<ExecOutput> => {
    // ouch runs as this (host) process's uid, and it creates its outputs
    // itself: archive entry names and symlinks, and, with the -y we pass,
    // through a dangling symlink at the output path. None of that is
    // covered by our path checks, so no ouch subcommand runs here.
    // Extract runs inside the running project (the archive editor);
    // compress follows.
    throw new Error(
      `ouch ${JSON.stringify(args?.[0])} is not available here; run it in the project`,
    );
  };

  // backups
  rustic = async (
    args: string[],
    {
      timeout = 120_000,
      maxSize = 10_000_000, // the json output can be quite large
      cwd,
      env,
      onStdoutLine,
      onStderrLine,
    }: {
      timeout?: number;
      maxSize?: number;
      cwd?: string;
      env?: { [name: string]: string };
      onStdoutLine?: (line: string) => void;
      onStderrLine?: (line: string) => void;
    } = {},
  ): Promise<ExecOutput> => {
    return await rustic(args, {
      repo: this.rusticRepo,
      safeAbsPath: this.safeAbsPath,
      timeout,
      maxSize,
      host: this.host,
      cwd,
      env,
      onStdoutLine,
      onStderrLine,
    });
  };

  ripgrep = async (
    path: string,
    pattern: string,
    options?: RipgrepOptions,
  ): Promise<ExecOutput> => {
    return await ripgrep(
      await this.resolveSandboxPath(path),
      pattern,
      capTimeout(options, MAX_TIMEOUT),
    );
  };

  // hard link
  link = async (existingPath: string, newPath: string) =>
    await this.withMutationLocks([existingPath, newPath], () =>
      this.linkUnlocked(existingPath, newPath),
    );

  private linkUnlocked = async (existingPath: string, newPath: string) => {
    this.assertSafeModeLinkPolicy("link", newPath);
    await Promise.all([
      this.safeAbsPath(existingPath),
      this.safeAbsPath(newPath),
    ]);
    const openAt2Target = await this.getOpenAt2DualPathTarget(
      existingPath,
      newPath,
    );
    if (
      openAt2Target != null &&
      typeof openAt2Target.root.link === "function"
    ) {
      try {
        openAt2Target.root.link(openAt2Target.srcRel, openAt2Target.destRel);
        return;
      } catch (err) {
        this.throwOpenAt2PathError(existingPath, err);
      }
    }
    const [srcPath, destPath] = await this.resolveReadWriteSandboxPaths(
      existingPath,
      newPath,
    );
    return await link(srcPath, destPath);
  };

  lstat = async (path: string) => {
    return await lstat(await this.resolveSandboxPath(path));
  };

  mkdir = async (path: string, options?) => {
    this.assertWritable(path);
    await this.verifyExistingAncestorInSandbox(path);
    const openAt2Target = await this.getOpenAt2PathTarget(path);
    let recursive = false;
    let mode: number | string | undefined;
    if (typeof options === "number" || typeof options === "string") {
      mode = options;
    } else if (options != null && typeof options === "object") {
      recursive = !!options.recursive;
      mode = options.mode;
    }
    const modeNum = mode == null ? 0o777 : this.parseFsMode(mode);
    if (openAt2Target != null && modeNum != null) {
      try {
        openAt2Target.root.mkdir(openAt2Target.rel, recursive, modeNum);
        return;
      } catch (err) {
        this.throwOpenAt2PathError(path, err);
      }
    }
    const absPath = await this.resolveSandboxPath(path);
    await mkdir(absPath, options);
    // For create paths, re-validate post-create target resolves in sandbox.
    await this.safeAbsPath(path);
  };

  private readFileLock = new Set<string>();
  readRegularFileAuthorized = async ({
    path,
    authorizeCanonicalIdentity,
    maxBytes = 8 * 1024 * 1024,
    encoding,
    lock,
  }: {
    path: string;
    authorizeCanonicalIdentity: (identity: string) => void;
    maxBytes?: number;
    encoding?: string;
    lock?: number;
  }): Promise<string | Buffer> => {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
      throw new Error("invalid regular-file read limit");
    }
    const opened = await this.openVerifiedHandle({
      path,
      flags: constants.O_RDONLY | constants.O_NONBLOCK,
      specialFileCode: "EACCES",
    });
    try {
      authorizeCanonicalIdentity(
        await this.canonicalIdentityForOpenedHandle(opened),
      );
      const info = await opened.handle.stat();
      if (!info.isFile()) {
        const err: NodeJS.ErrnoException = new Error(
          `EACCES: regular file required, open '${path}'`,
        );
        err.code = "EACCES";
        throw err;
      }
      if (info.size > maxBytes) {
        const err: NodeJS.ErrnoException = new Error(
          `EFBIG: file exceeds read limit, open '${path}'`,
        );
        err.code = "EFBIG";
        throw err;
      }
      const p = opened.pathInSandbox;
      if (this.readFileLock.has(p)) {
        throw new ConatError(`path is locked - ${p}`, { code: "LOCK" });
      }
      if (lock) this._lockFile(p, lock);
      const chunks: Buffer[] = [];
      let size = 0;
      const buffer = Buffer.allocUnsafe(Math.min(1024 * 1024, maxBytes + 1));
      while (true) {
        const { bytesRead } = await opened.handle.read(
          buffer,
          0,
          Math.min(buffer.length, maxBytes + 1 - size),
          null,
        );
        if (bytesRead === 0) break;
        size += bytesRead;
        if (size > maxBytes) {
          const err: NodeJS.ErrnoException = new Error(
            `EFBIG: file exceeds read limit, open '${path}'`,
          );
          err.code = "EFBIG";
          throw err;
        }
        chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
      }
      const content = Buffer.concat(chunks, size);
      return encoding ? content.toString(encoding as BufferEncoding) : content;
    } finally {
      await opened.handle.close();
    }
  };

  // One bounded range of a regular file, read through a verified descriptor.
  // authorizeCanonicalIdentity (if given) checks the opened file's canonical
  // identity before any byte is read; maxFileBytes (if given) refuses (EFBIG)
  // files whose total size exceeds it.  Reads past the end return short or
  // empty data, never other bytes.
  readFileRangeAuthorized = async ({
    path,
    offset,
    length,
    authorizeCanonicalIdentity,
    maxFileBytes,
  }: FileRangeOptions & {
    path: string;
    authorizeCanonicalIdentity?: (identity: string) => void;
    maxFileBytes?: number;
  }): Promise<FileRangeResult> => {
    const range = validateFileRange({ offset, length });
    if (
      maxFileBytes != null &&
      (!Number.isSafeInteger(maxFileBytes) || maxFileBytes < 0)
    ) {
      throw new Error("invalid file size limit");
    }
    const opened = await this.openVerifiedHandle({
      path,
      flags: constants.O_RDONLY | constants.O_NONBLOCK,
      specialFileCode: "EACCES",
    });
    try {
      if (authorizeCanonicalIdentity != null) {
        authorizeCanonicalIdentity(
          await this.canonicalIdentityForOpenedHandle(opened),
        );
      }
      const info = await opened.handle.stat();
      if (!info.isFile()) {
        throw regularFileRequired(path);
      }
      if (maxFileBytes != null && info.size > maxFileBytes) {
        const err: NodeJS.ErrnoException = new Error(
          `EFBIG: file exceeds read limit, open '${path}'`,
        );
        err.code = "EFBIG";
        throw err;
      }
      if (this.readFileLock.has(opened.pathInSandbox)) {
        throw new ConatError(`path is locked - ${opened.pathInSandbox}`, {
          code: "LOCK",
        });
      }
      const want = Math.max(
        0,
        Math.min(range.length, info.size - range.offset),
      );
      const buffer = Buffer.alloc(want);
      let got = 0;
      while (got < want) {
        const { bytesRead } = await opened.handle.read(
          buffer,
          got,
          want - got,
          range.offset + got,
        );
        if (bytesRead === 0) break;
        got += bytesRead;
      }
      return {
        data: buffer.subarray(0, got),
        size: info.size,
        eof: range.offset + got >= info.size,
      };
    } finally {
      await opened.handle.close();
    }
  };

  readFileRange = async (
    path: string,
    options: FileRangeOptions,
  ): Promise<FileRangeResult> =>
    await this.readFileRangeAuthorized({ ...validateFileRange(options), path });

  // sha256 and size of a whole regular file, read through a verified
  // descriptor in bounded pieces.
  sha256File = async (path: string): Promise<FileHashResult> => {
    const opened = await this.openVerifiedHandle({
      path,
      flags: constants.O_RDONLY | constants.O_NONBLOCK,
      specialFileCode: "EACCES",
    });
    try {
      if (!(await opened.handle.stat()).isFile()) {
        throw regularFileRequired(path);
      }
      const hash = createHash("sha256");
      const buffer = Buffer.alloc(1024 * 1024);
      let size = 0;
      while (true) {
        const { bytesRead } = await opened.handle.read(
          buffer,
          0,
          buffer.length,
          size,
        );
        if (bytesRead === 0) break;
        hash.update(buffer.subarray(0, bytesRead));
        size += bytesRead;
      }
      return { sha256: hash.digest("hex"), size };
    } finally {
      await opened.handle.close();
    }
  };

  // Write one bounded chunk at offset.  The file is created only for a chunk
  // at offset 0 and is never truncated; a chunk may not start beyond the
  // current end (no holes), so rewriting a chunk (a retry) is harmless.
  writeFileChunk = async (
    path: string,
    options: FileChunkWriteOptions,
  ): Promise<FileChunkWriteResult> =>
    await this.withMutationLocks([path], () =>
      this.writeFileChunkUnlocked(path, options),
    );

  private writeFileChunkUnlocked = async (
    path: string,
    options: FileChunkWriteOptions,
  ): Promise<FileChunkWriteResult> => {
    this.assertWritable(path);
    const { offset, data } = validateFileChunkWrite(options);
    const create = offset === 0;
    const beyondEnd = (size: number): NodeJS.ErrnoException => {
      const err: NodeJS.ErrnoException = new Error(
        `EINVAL: chunk offset ${offset} is beyond the end (${size}) of '${path}'`,
      );
      err.code = "EINVAL";
      err.path = path;
      return err;
    };
    const fd = await this.openAt2WriteWithRetry({
      path,
      create,
      truncate: false,
      append: false,
      mode: 0o666,
    });
    if (fd != null) {
      try {
        const info = await fstatFd(fd);
        if (!info.isFile()) throw regularFileRequired(path);
        if (offset > info.size) throw beyondEnd(info.size);
        await writeAllAt(
          (buffer, off, len, pos) => writeFd(fd, buffer, off, len, pos),
          data,
          offset,
        );
        return { size: (await fstatFd(fd)).size };
      } finally {
        try {
          await closeFd(fd);
        } catch {}
      }
    }
    const { handle } = await this.openVerifiedHandle({
      path,
      flags: constants.O_WRONLY | (create ? constants.O_CREAT : 0),
      mode: 0o666,
      specialFileCode: "EACCES",
    });
    try {
      const info = await handle.stat();
      if (!info.isFile()) throw regularFileRequired(path);
      if (offset > info.size) throw beyondEnd(info.size);
      await writeAllAt(
        async (buffer, off, len, pos) =>
          (await handle.write(buffer, off, len, pos)).bytesWritten,
        data,
        offset,
      );
      return { size: (await handle.stat()).size };
    } finally {
      await handle.close();
    }
  };

  readFile = async (
    path: string,
    encoding?: any,
    lock?: number,
  ): Promise<string | Buffer> => {
    const { pathInSandbox } = await this.resolvePathInSandbox(path);
    const p = this.unsafeMode ? pathInSandbox : await this.safeAbsPath(path);
    if (this.readFileLock.has(p)) {
      throw new ConatError(`path is locked - ${p}`, { code: "LOCK" });
    }
    if (lock) {
      this._lockFile(p, lock);
    }
    return await this.readFileIgnoringLock(path, encoding);
  };

  private readFileIgnoringLock = async (
    path: string,
    encoding?: any,
  ): Promise<string | Buffer> => {
    const openAt2Target = await this.getOpenAt2PathTarget(path);
    let openReadFd: number | null = null;
    if (
      openAt2Target != null &&
      typeof openAt2Target.root.openRead === "function"
    ) {
      try {
        openReadFd = openAt2Target.root.openRead(openAt2Target.rel);
      } catch (err) {
        this.throwIfOpenAt2Unavailable(
          openAt2Target.sandboxBasePath,
          "openRead",
          err,
        );
        if (this.parseOpenAt2Error(err).code === "EINVAL") {
          this.throwOpenAt2PathError(path, err);
        }
        // Preserve Node-compatible read error shape/messages by falling back
        // to the existing verified-handle path implementation.
      }
    }
    if (openReadFd != null) {
      try {
        return await readFileByFd(openReadFd, encoding);
      } finally {
        try {
          await closeFd(openReadFd);
        } catch {}
      }
    }
    const { handle } = await this.openVerifiedHandle({
      path,
      flags: constants.O_RDONLY,
    });
    try {
      return await handle.readFile(encoding);
    } finally {
      await handle.close();
    }
  };

  describeFile = async (path: string): Promise<FileDescription> => {
    const stats = await this.stat(path);
    if (stats.isDirectory()) {
      return { mime: "inode/directory" };
    }
    if (!stats.isFile()) {
      return { mime: "application/octet-stream" };
    }
    if (stats.size === 0) {
      return { mime: "inode/x-empty" };
    }
    const bytesToRead = Math.min(
      stats.size,
      DEFAULT_FILE_DESCRIPTION_TEXT_BYTES,
    );
    const { handle } = await this.openVerifiedHandle({
      path,
      flags: constants.O_RDONLY,
    });
    try {
      const buffer = Buffer.alloc(bytesToRead);
      const { bytesRead } = await handle.read(buffer, 0, bytesToRead, 0);
      const sample = buffer.subarray(0, bytesRead);
      if (sample.length === 0) {
        return { mime: "inode/x-empty" };
      }
      if (looksLikeTextBuffer(sample)) {
        return {
          mime: "text/plain",
          snippet: sample.toString("utf8"),
        };
      }
      return {
        mime: "application/octet-stream",
        snippet: formatHexSnippet(
          sample.subarray(0, DEFAULT_FILE_DESCRIPTION_HEX_BYTES),
        ),
      };
    } finally {
      await handle.close();
    }
  };

  createAuthorizedReadStream = async (
    path: string,
    options: {
      start?: number;
      end?: number;
      highWaterMark?: number;
    } = {},
    authorize?: (canonicalIdentity: string) => Promise<void> | void,
  ): Promise<ReadStream> => {
    const opened = await this.openVerifiedHandle({
      path,
      flags: constants.O_RDONLY,
    });
    try {
      if (authorize != null) {
        await authorize(await this.canonicalIdentityForOpenedHandle(opened));
      }
      const stream = opened.handle.createReadStream({
        start: options.start,
        end: options.end,
        highWaterMark: options.highWaterMark,
        autoClose: true,
      });
      stream.once("close", () => {
        void opened.handle.close().catch(() => {});
      });
      stream.once("error", () => {
        void opened.handle.close().catch(() => {});
      });
      return stream;
    } catch (err) {
      await opened.handle.close().catch(() => {});
      throw err;
    }
  };

  createReadStream = async (
    path: string,
    options: {
      start?: number;
      end?: number;
      highWaterMark?: number;
    } = {},
  ): Promise<ReadStream> =>
    await this.createAuthorizedReadStream(path, options);

  createWriteStream = async (path: string): Promise<WriteStream> => {
    this.assertWritable(path);
    const openWriteFd = await this.openAt2WriteWithRetry({
      path,
      create: true,
      truncate: true,
      append: false,
      mode: 0o666,
    });
    if (openWriteFd != null) {
      try {
        // When fd is provided, Node never reopens path. The pathname is only
        // retained for useful stream error messages.
        return createNodeWriteStream(path, {
          fd: openWriteFd,
          autoClose: true,
        });
      } catch (err) {
        await closeFd(openWriteFd).catch(() => {});
        throw err;
      }
    }
    if (!this.unsafeMode) {
      throw new Error(
        `descriptor-anchored writes are required for streamed write '${path}'`,
      );
    }
    return createNodeWriteStream(await this.resolveSandboxPath(path));
  };

  openReadOnlySubtree = async (
    path: string,
  ): Promise<{
    fs: SandboxedFilesystem;
    close: () => Promise<void>;
  }> => {
    if (process.platform !== "linux") {
      throw new Error("descriptor-anchored subtrees require Linux");
    }
    const opened = await this.openVerifiedHandle({
      path,
      flags: constants.O_RDONLY | constants.O_DIRECTORY,
    });
    try {
      const info = await opened.handle.stat();
      if (!info.isDirectory()) {
        const err: NodeJS.ErrnoException = new Error(
          `ENOTDIR: not a directory, open '${path}'`,
        );
        err.code = "ENOTDIR";
        err.path = path;
        throw err;
      }
      // Keep this descriptor open for the subtree lifetime. Replacing the
      // project-controlled pathname cannot change what this proc fd path
      // names. Use our pid rather than /proc/self so sandboxed subprocesses
      // can also resolve the anchored directory while the handle is open.
      const fs = new SandboxedFilesystem(
        `/proc/${process.pid}/fd/${opened.handle.fd}`,
        { readonly: true },
      );
      let closed = false;
      return {
        fs,
        close: async () => {
          if (closed) return;
          closed = true;
          fs.close();
          await opened.handle.close().catch(() => {});
        },
      };
    } catch (err) {
      await opened.handle.close().catch(() => {});
      throw err;
    }
  };

  lockFile = async (path: string, lock?: number) => {
    const p = await this.resolveSandboxPath(path);
    this._lockFile(p, lock);
  };

  private _lockFile = (path: string, lock?: number) => {
    if (lock) {
      this.readFileLock.add(path);
      setTimeout(() => {
        this.readFileLock.delete(path);
      }, lock);
    } else {
      this.readFileLock.delete(path);
    }
  };

  readdir = async (path: string, options?) => {
    const x = (await readdir(
      await this.resolveSandboxPath(path),
      options,
    )) as any[];
    if (options?.withFileTypes) {
      const sandboxBasePath = await this.resolveSandboxBasePath();
      // each entry in x has a name and parentPath field, which refers to the
      // absolute paths to the directory that contains x or the target of x (if
      // it is a link).  This is an absolute path on the fileserver, which we try
      // not to expose from the sandbox, hence we modify them all if possible.
      for (const a of x) {
        if (relativePathWithin(a.name, sandboxBasePath) != null) {
          a.name = this.toSandboxRelativePath(a.name, sandboxBasePath);
        }
        if (relativePathWithin(a.parentPath, sandboxBasePath) != null) {
          a.parentPath = this.toSandboxRelativePath(
            a.parentPath,
            sandboxBasePath,
          );
        }
        if (relativePathWithin(a.name, this.path) != null) {
          a.name = this.toSandboxRelativePath(a.name, this.path);
        }
        if (relativePathWithin(a.parentPath, this.path) != null) {
          a.parentPath = this.toSandboxRelativePath(a.parentPath, this.path);
        }
      }
    }

    return x;
  };

  readlink = async (path: string): Promise<string> => {
    return await readlink(await this.resolveSandboxPath(path));
  };

  realpath = async (path: string): Promise<string> => {
    const {
      pathInSandbox,
      sandboxBasePath,
      absoluteHomeAlias,
      absoluteTempAlias,
    } = await this.resolvePathInSandbox(path);
    const x = await realpath(pathInSandbox);
    const rel = this.toSandboxRelativePath(x, sandboxBasePath);
    if (absoluteHomeAlias) {
      if (rel === "") {
        return absoluteHomeAlias;
      }
      return `${absoluteHomeAlias}/${rel}`;
    }
    if (absoluteTempAlias) {
      const prefix = "/tmp";
      if (rel === "" || rel === "/") {
        return prefix;
      }
      return `${prefix}/${rel}`;
    }
    return rel;
  };

  rename = async (oldPath: string, newPath: string) =>
    await this.withMutationLocks([oldPath, newPath], () =>
      this.renameUnlocked(oldPath, newPath),
    );

  private renameUnlocked = async (oldPath: string, newPath: string) => {
    await Promise.all([this.safeAbsPath(oldPath), this.safeAbsPath(newPath)]);
    const openAt2Target = await this.getOpenAt2DualPathTarget(oldPath, newPath);
    if (openAt2Target != null) {
      try {
        openAt2Target.root.rename(openAt2Target.srcRel, openAt2Target.destRel);
        return;
      } catch (err) {
        this.throwOpenAt2PathError(oldPath, err);
      }
    }
    const [srcPath, destPath] = await this.resolveReadWriteSandboxPaths(
      oldPath,
      newPath,
    );
    await this.preflightExistingSource(oldPath, srcPath);
    await rename(srcPath, destPath);
  };

  move = async (src: string, dest: string, options?: { overwrite?: boolean }) =>
    await this.withMutationLocks([src, dest], () =>
      this.moveUnlocked(src, dest, options),
    );

  private moveUnlocked = async (
    src: string,
    dest: string,
    options?: { overwrite?: boolean },
  ) => {
    await Promise.all([this.safeAbsPath(src), this.safeAbsPath(dest)]);
    const overwrite = !!options?.overwrite;
    if (this.isOpenAt2Enabled()) {
      const [srcResolved, destResolved] = await Promise.all([
        this.resolvePathInSandbox(src),
        this.resolvePathInSandbox(dest),
      ]);
      if (srcResolved.sandboxBasePath !== destResolved.sandboxBasePath) {
        const exdev: NodeJS.ErrnoException = new Error(
          "cross-base move is not supported",
        );
        exdev.code = "EXDEV";
        exdev.path = dest;
        throw exdev;
      }
    }
    const openAt2Target = await this.getOpenAt2DualPathTarget(src, dest);
    if (openAt2Target != null) {
      if (
        !overwrite &&
        typeof openAt2Target.root.renameNoReplace === "function"
      ) {
        try {
          openAt2Target.root.renameNoReplace(
            openAt2Target.srcRel,
            openAt2Target.destRel,
          );
          return;
        } catch (err) {
          const { code } = this.parseOpenAt2Error(err);
          this.throwIfOpenAt2Unavailable(
            openAt2Target.sandboxBasePath,
            "renameNoReplace",
            err,
          );
          if (code === "EXDEV") {
            const exdev: NodeJS.ErrnoException =
              err instanceof Error
                ? err
                : new Error("cross-device move is not supported");
            exdev.code = "EXDEV";
            exdev.path = dest;
            throw exdev;
          }
          this.throwOpenAt2PathError(src, err);
        }
      } else if (overwrite) {
        try {
          openAt2Target.root.rename(
            openAt2Target.srcRel,
            openAt2Target.destRel,
          );
          return;
        } catch (err) {
          const { code } = this.parseOpenAt2Error(err);
          this.throwIfOpenAt2Unavailable(
            openAt2Target.sandboxBasePath,
            "rename",
            err,
          );
          if (code === "EXDEV") {
            const exdev: NodeJS.ErrnoException =
              err instanceof Error
                ? err
                : new Error("cross-device move is not supported");
            exdev.code = "EXDEV";
            exdev.path = dest;
            throw exdev;
          }
          this.throwOpenAt2PathError(src, err);
        }
      }
    }

    const [srcPath, destPath] = await this.resolveReadWriteSandboxPaths(
      src,
      dest,
    );
    await this.preflightExistingSource(src, srcPath);
    await move(srcPath, destPath, options);
  };

  // Never remove a sandbox root itself (the home, /tmp, /scratch or the
  // rootfs). A path that resolves to one ("", ".", "/", "a/..") has no
  // openat2-relative form, so without this the recursive rm below would fall
  // back to removing the whole base directory.
  private assertNotSandboxRoot = async (path: string, syscall: string) => {
    if (typeof path != "string") {
      throw Error(`path must be a string but is of type ${typeof path}`);
    }
    const { pathInSandbox, sandboxBasePath } =
      await this.resolvePathInSandbox(path);
    if (nodePath.resolve(pathInSandbox) == nodePath.resolve(sandboxBasePath)) {
      throw new SandboxError(
        `EPERM: operation not permitted, cannot remove the root '${path}'`,
        { errno: -1, code: "EPERM", syscall, path },
      );
    }
  };

  rm = async (path: string | string[], options?: RemoveOptions) =>
    await this.withMutationLocks(typeof path == "string" ? [path] : path, () =>
      this.rmUnlocked(path, options),
    );

  private rmUnlocked = async (
    path: string | string[],
    options?: RemoveOptions,
  ) => {
    const paths = typeof path == "string" ? [path] : path;
    for (const inputPath of paths) {
      await this.assertNotSandboxRoot(inputPath, "rm");
    }
    if (options?.sudo) {
      for (const inputPath of paths) {
        this.assertWritable(inputPath);
        const target = await this.getPrivilegedDeleteTarget(inputPath);
        await runPrivilegedDelete(
          privilegedRemoveTarget({
            root: target.root,
            rel: target.rel,
            options,
          }),
        );
        void this.notifySyncFsLocalDelete(inputPath);
      }
      return;
    }
    const recursive = !!(
      options != null &&
      typeof options === "object" &&
      options.recursive
    );
    const force = !!(
      options != null &&
      typeof options === "object" &&
      options.force
    );
    if (!recursive) {
      for (const inputPath of paths) {
        this.assertWritable(inputPath);
      }
      await Promise.all(
        paths.map((inputPath) => this.removeEntry(inputPath, options, force)),
      );
      return;
    }
    const v = await this.resolveWritableSandboxPaths(paths);
    const f = async (inputPath: string, absPath: string) => {
      if (
        recursive &&
        /^\/mnt\/cocalc\/project-[0-9a-f-]{36}(?:-scratch)?$/u.test(this.path)
      ) {
        const target = await this.getPrivilegedDeleteTarget(inputPath);
        await runPrivilegedDelete(
          privilegedRemoveTarget({
            root: target.root,
            rel: target.rel,
            options,
          }),
        );
        void this.notifySyncFsLocalDelete(inputPath);
        return;
      }
      const openAt2Target = await this.getOpenAt2PathTarget(inputPath);
      if (
        recursive &&
        openAt2Target != null &&
        typeof openAt2Target.root.rm === "function"
      ) {
        // Recursive removal with openat2 hardening (a single entry is
        // removed by removeEntry).
        try {
          await runNativeFsTask(() =>
            Promise.resolve(
              openAt2Target.root.rm!(openAt2Target.rel, recursive, force),
            ),
          );
          void this.notifySyncFsLocalDelete(inputPath);
          return;
        } catch (err) {
          this.throwIfOpenAt2Unavailable(
            openAt2Target.sandboxBasePath,
            "rm",
            err,
          );
          this.throwOpenAt2PathError(inputPath, err);
        }
      }
      await this.preflightExistingSource(inputPath, absPath);
      await rm(absPath, options);
      void this.notifySyncFsLocalDelete(inputPath);
    };
    await Promise.all(v.map((absPath, i) => f(paths[i], absPath)));
  };

  // Remove one entry that is not a directory (a file, FIFO, socket, device or
  // symlink) the way unlink(2) does: the parent is opened beneath the sandbox
  // root with no symlinks, and the entry itself is never opened or followed.
  // So a special file can be removed (the checked path below opens the entry to
  // pin its inode, and refuses special files), and so can a symlink whose
  // target is outside the sandbox, without touching that target. A symlink in
  // the parent path (ELOOP), a directory (EISDIR) or no openat2 keeps the
  // checked path, which refuses anything that resolves outside the sandbox.
  private removeEntry = async (
    path: string,
    options: RemoveOptions | undefined,
    force: boolean,
  ): Promise<void> => {
    if (typeof path != "string") {
      throw Error(`path must be a string but is of type ${typeof path}`);
    }
    const openAt2Target = await this.getOpenAt2PathTarget(path);
    if (openAt2Target != null) {
      try {
        openAt2Target.root.unlink(openAt2Target.rel);
        void this.notifySyncFsLocalDelete(path);
        return;
      } catch (err) {
        const code = this.parseOpenAt2Error(err).code;
        if (code === "ENOENT" && force) return;
        if (code !== "ELOOP" && code !== "EISDIR") {
          this.throwOpenAt2PathError(path, err);
        }
      }
    }
    const absPath = await this.safeAbsPath(path);
    await this.preflightExistingSource(path, absPath);
    await rm(absPath, options);
    void this.notifySyncFsLocalDelete(path);
  };

  rmdir = async (path: string, options?: RemoveDirOptions) =>
    await this.withMutationLocks([path], () =>
      this.rmdirUnlocked(path, options),
    );

  private rmdirUnlocked = async (path: string, options?: RemoveDirOptions) => {
    await this.assertNotSandboxRoot(path, "rmdir");
    this.assertWritable(path);
    if (options?.sudo) {
      const target = await this.getPrivilegedDeleteTarget(path);
      await runPrivilegedDelete(
        privilegedRemoveDirTarget({
          root: target.root,
          rel: target.rel,
          options,
        }),
      );
      void this.notifySyncFsLocalDelete(path);
      return;
    }
    await this.safeAbsPath(path);
    const recursive = !!(
      options != null &&
      typeof options === "object" &&
      options.recursive
    );
    if (recursive) {
      // Keep recursive rmdir fail-closed by routing through the hardened rm path.
      // (rmdir already holds path's lock)
      await this.rmUnlocked(path, { recursive: true, force: false });
      return;
    }
    const openAt2Target = await this.getOpenAt2PathTarget(path);
    if (openAt2Target != null) {
      try {
        openAt2Target.root.rmdir(openAt2Target.rel);
        return;
      } catch (err) {
        this.throwOpenAt2PathError(path, err);
      }
    }
    const absPath = await this.resolveWritableSandboxPath(path);
    await this.preflightExistingSource(path, absPath);
    await rmdir(absPath, options);
  };

  stat = async (path: string) => {
    return await stat(await this.resolveSandboxPath(path));
  };

  symlink = async (target: string, path: string) =>
    await this.withMutationLocks([path], () =>
      this.symlinkUnlocked(target, path),
    );

  private symlinkUnlocked = async (target: string, path: string) => {
    this.assertSafeModeLinkPolicy("symlink", path);
    const [targetPath, linkPath] = await Promise.all([
      this.resolveSandboxPath(target),
      this.resolveWritableSandboxPath(path),
    ]);
    const openAt2Target = await this.getOpenAt2PathTarget(path);
    if (
      openAt2Target != null &&
      typeof openAt2Target.root.symlink === "function"
    ) {
      try {
        openAt2Target.root.symlink(targetPath, openAt2Target.rel);
        return;
      } catch (err) {
        this.throwOpenAt2PathError(path, err);
      }
    }
    return await symlink(targetPath, linkPath);
  };

  truncate = async (path: string, len?: number) =>
    await this.withMutationLocks([path], () =>
      this.truncateUnlocked(path, len),
    );

  private truncateUnlocked = async (path: string, len?: number) => {
    this.assertWritable(path);
    await this.safeAbsPath(path);
    const openAt2Target = await this.getOpenAt2PathTarget(path);
    if (openAt2Target != null) {
      try {
        openAt2Target.root.truncate(openAt2Target.rel, len ?? 0);
        return;
      } catch (err) {
        this.throwOpenAt2PathError(path, err);
      }
    }
    const { handle } = await this.openVerifiedHandle({
      path,
      flags: constants.O_RDWR,
    });
    try {
      await handle.truncate(len);
    } finally {
      await handle.close();
    }
  };

  unlink = async (path: string) =>
    await this.withMutationLocks([path], () => this.unlinkUnlocked(path));

  private unlinkUnlocked = async (path: string) => {
    this.assertWritable(path);
    // Like removeEntry: unlinkat never follows the entry, so a symlink whose
    // target is outside the sandbox can be removed. Without openat2 the
    // checked path below still refuses it.
    const openAt2Target = await this.getOpenAt2PathTarget(path);
    if (openAt2Target != null) {
      try {
        openAt2Target.root.unlink(openAt2Target.rel);
        void this.notifySyncFsLocalDelete(path);
        return;
      } catch (err) {
        this.throwOpenAt2PathError(path, err);
      }
    }
    const abs = await this.resolveWritableSandboxPath(path);
    await this.preflightExistingSource(path, abs);
    await unlink(abs);
    void this.notifySyncFsLocalDelete(path);
  };

  utimes = async (
    path: string,
    atime: number | string | Date,
    mtime: number | string | Date,
  ) => {
    this.assertWritable(path);
    await this.safeAbsPath(path);
    const openAt2Target = await this.getOpenAt2PathTarget(path);
    if (
      openAt2Target != null &&
      typeof openAt2Target.root.utimes === "function"
    ) {
      try {
        openAt2Target.root.utimes(
          openAt2Target.rel,
          toTimespecNs(atime),
          toTimespecNs(mtime),
        );
        return;
      } catch (err) {
        this.throwOpenAt2PathError(path, err);
      }
    }
    const { handle } = await this.openVerifiedHandle({
      path,
      flags: constants.O_RDONLY,
    });
    try {
      await handle.utimes(atime, mtime);
    } finally {
      await handle.close();
    }
  };

  // Resolved sandbox base a watched path belongs to, for fd-containment checks
  // on re-reads. undefined in unsafe mode (no containment enforced).
  private watchContainmentBase = async (
    path: string,
  ): Promise<string | undefined> => {
    if (this.unsafeMode) {
      return undefined;
    }
    const { sandboxBasePath } = await this.resolvePathInSandbox(path);
    return await this.resolveSandboxBasePathForComparison(sandboxBasePath);
  };

  watch = async (
    path: string,
    options: WatchOptions = {},
  ): Promise<WatchIterator> => {
    return watch(
      await this.resolveSandboxPath(path),
      options,
      this.lastOnDisk,
      this.lastOnDiskHash,
      await this.watchContainmentBase(path),
    );
  };

  private async writeFileAtomically(
    path: string,
    targetPath: string,
    data: string | Buffer,
  ): Promise<void> {
    // Sync-fs watches the destination, so never expose a truncate/write gap.
    let existingMode: number | undefined;
    try {
      existingMode = (await stat(targetPath)).mode & 0o7777;
    } catch (err: any) {
      if (err?.code !== "ENOENT") {
        throw err;
      }
    }

    const tempPath = join(
      dirname(path),
      `.${basename(path)}.tmp.${process.pid}.${randomUUID()}`,
    );
    let tempCreated = false;
    try {
      const openWriteFd = await this.openAt2WriteWithRetry({
        path: tempPath,
        create: true,
        truncate: true,
        append: false,
        mode: existingMode ?? 0o666,
      });
      if (openWriteFd != null) {
        tempCreated = true;
        try {
          await writeFileByFd(openWriteFd, data);
        } finally {
          try {
            await closeFd(openWriteFd);
          } catch {}
        }
      } else {
        const { handle } = await this.openVerifiedHandle({
          path: tempPath,
          flags: constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
          mode: existingMode ?? 0o666,
        });
        tempCreated = true;
        try {
          await handle.writeFile(data);
        } finally {
          await handle.close();
        }
      }
      if (existingMode != null) {
        await this.chmod(tempPath, existingMode);
      }
      // The caller (writeFile) already holds this path's lock.
      await this.renameUnlocked(tempPath, path);
      tempCreated = false;
    } finally {
      if (tempCreated) {
        try {
          await this.unlinkUnlocked(tempPath);
        } catch (err: any) {
          if (err?.code !== "ENOENT") {
            logger.warn("unable to remove atomic write temporary file", {
              path: tempPath,
              err: String(err),
            });
          }
        }
      }
    }
  }

  writeFile = async (
    path: string,
    data: string | Buffer | PatchWriteRequest,
    saveLast?: boolean,
  ) =>
    await this.withMutationLocks([path], () =>
      this.writeFileUnlocked(path, data, saveLast),
    );

  private writeFileUnlocked = async (
    path: string,
    data: string | Buffer | PatchWriteRequest,
    saveLast?: boolean,
  ) => {
    this.assertWritable(path);
    const { pathInSandbox } = await this.resolvePathInSandbox(path);
    const p = this.unsafeMode ? pathInSandbox : await this.safeAbsPath(path);
    if (isPatchRequest(data)) {
      const encoding = data.encoding ?? "utf8";
      const normalizedEncoding = encoding === "utf-8" ? "utf8" : encoding;
      const openAt2Target = await this.getOpenAt2PathTarget(path);
      let current: string;
      let openReadFd: number | null = null;
      if (
        openAt2Target != null &&
        typeof openAt2Target.root.openRead === "function"
      ) {
        try {
          openReadFd = openAt2Target.root.openRead(openAt2Target.rel);
        } catch (err) {
          const { code } = this.parseOpenAt2Error(err);
          this.throwIfOpenAt2Unavailable(
            openAt2Target.sandboxBasePath,
            "openRead",
            err,
          );
          if (code === "ENOENT") {
            const e: NodeJS.ErrnoException = new Error(
              "Mismatched base version for patch write",
            );
            e.code = "ETAG_MISMATCH";
            e.path = p;
            throw e;
          }
          this.throwOpenAt2PathError(path, err);
        }
      }
      if (openReadFd != null) {
        try {
          current = (await readFileByFd(openReadFd, encoding)) as string;
        } finally {
          try {
            await closeFd(openReadFd);
          } catch {}
        }
      } else {
        let handle: Awaited<ReturnType<typeof open>> | undefined;
        try {
          const opened = await this.openVerifiedHandle({
            path,
            flags: constants.O_RDONLY,
          });
          handle = opened.handle;
          current = (await handle.readFile({ encoding })) as string;
        } catch (err: any) {
          if (err?.code === "ENOENT") {
            err.code = "ETAG_MISMATCH";
          }
          throw err;
        } finally {
          if (handle != null) {
            try {
              await handle.close();
            } catch {}
          }
        }
      }
      const currentHash = createHash("sha256")
        .update(Buffer.from(current, normalizedEncoding))
        .digest("hex");
      if (currentHash !== data.sha256) {
        const err: NodeJS.ErrnoException = new Error(
          "Mismatched base version for patch write",
        );
        err.code = "ETAG_MISMATCH";
        err.path = p;
        throw err;
      }
      let compressedPatch: CompressedPatch;
      try {
        compressedPatch =
          typeof data.patch === "string"
            ? (JSON.parse(data.patch) as CompressedPatch)
            : data.patch;
      } catch {
        const err: NodeJS.ErrnoException = new Error(
          "Invalid patch format for writeFile",
        );
        err.code = "EINVAL";
        err.path = p;
        throw err;
      }
      if (!Array.isArray(compressedPatch)) {
        const err: NodeJS.ErrnoException = new Error(
          "Invalid patch payload for writeFile",
        );
        err.code = "EINVAL";
        err.path = p;
        throw err;
      }
      const [patched, clean] = apply_patch(compressedPatch, current);
      if (!clean) {
        const err: NodeJS.ErrnoException = new Error(
          "Failed to apply patch cleanly",
        );
        err.code = "PATCH_FAILED";
        err.path = p;
        throw err;
      }
      const encoded = Buffer.from(patched, normalizedEncoding);
      if (saveLast === true) {
        await this.writeFileAtomically(path, p, encoded);
      } else {
        const openWriteFd = await this.openAt2WriteWithRetry({
          path,
          create: false,
          truncate: true,
          append: false,
          mode: 0o666,
          missingAsEtagMismatch: true,
        });
        if (openWriteFd != null) {
          try {
            await writeFileByFd(openWriteFd, encoded);
          } finally {
            try {
              await closeFd(openWriteFd);
            } catch {}
          }
        } else {
          const { handle } = await this.openVerifiedHandle({
            path,
            flags: constants.O_RDWR,
          });
          try {
            await handle.truncate(0);
            await handle.write(encoded, 0, encoded.length, 0);
          } finally {
            await handle.close();
          }
        }
      }
      if (saveLast) {
        this.lastOnDisk.set(p, patched);
        this.lastOnDiskHash.set(`${p}-${sha1(patched)}`, true);
      }
      if (saveLast) {
        await this.notifySyncFsLocalWrite(path, patched);
      }
      return;
    }
    if (saveLast === true) {
      await this.writeFileAtomically(path, p, data);
      if (typeof data === "string") {
        this.lastOnDisk.set(p, data);
        this.lastOnDiskHash.set(`${p}-${sha1(data)}`, true);
        await this.notifySyncFsLocalWrite(path, data);
      }
      return;
    }
    const openWriteFd = await this.openAt2WriteWithRetry({
      path,
      create: true,
      truncate: true,
      append: false,
      mode: 0o666,
    });
    if (openWriteFd != null) {
      try {
        await writeFileByFd(openWriteFd, data as any);
      } finally {
        try {
          await closeFd(openWriteFd);
        } catch {}
      }
      return;
    }
    const writeToHandle = async (
      handle: Awaited<ReturnType<typeof open>>,
    ): Promise<void> => {
      try {
        await handle.truncate(0);
        await handle.writeFile(data as any);
      } finally {
        await handle.close();
      }
    };
    try {
      const { handle } = await this.openVerifiedHandle({
        path,
        flags: constants.O_RDWR,
      });
      await writeToHandle(handle);
    } catch (err: any) {
      if (err?.code !== "ENOENT") {
        throw err;
      }
      try {
        const { handle } = await this.openVerifiedHandle({
          path,
          flags: constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
          mode: 0o666,
          // Avoid delaying first write to freshly-created files; this keeps
          // directory watch events stable (add, then later unlink).
          verify: false,
        });
        try {
          await handle.writeFile(data as any);
        } finally {
          await handle.close();
        }
      } catch (createErr: any) {
        if (createErr?.code !== "EEXIST") {
          throw createErr;
        }
        const { handle } = await this.openVerifiedHandle({
          path,
          flags: constants.O_RDWR,
        });
        await writeToHandle(handle);
      }
    }
  };

  // Create path with data, refusing (EEXIST) if anything already has that
  // name, for "save as a copy" without ever replacing a file.  Only through
  // openat2, beneath the sandbox root: the data goes to a fresh hidden file,
  // then is renamed into place without replacing.  Without openat2 it is
  // refused (ENOTSUP), never done by path.  The open, the rename and the
  // cleanup are separate root-anchored calls: none can leave the sandbox,
  // but if a parent directory is swapped (by a writer inside the project)
  // between them, the rename or cleanup can resolve a different parent in
  // the sandbox and a partial temp file can be left behind.
  createFileExclusive = async (path: string, data: string | Buffer) =>
    await this.withMutationLocks([path], async () => {
      this.assertWritable(path);
      const target = await this.getOpenAt2PathTarget(path);
      if (
        target == null ||
        typeof target.root.openWrite !== "function" ||
        typeof target.root.renameNoReplace !== "function"
      ) {
        throw new SandboxError(
          `ENOTSUP: creating a file exclusively needs openat2, '${path}'`,
          { errno: -95, code: "ENOTSUP", syscall: "open", path },
        );
      }
      const dir = posix.dirname(target.rel);
      const temp = posix.join(
        dir,
        `.${posix.basename(target.rel)}.${randomUUID()}.partial`,
      );
      let fd: number;
      try {
        fd = target.root.openWrite(temp, true, true, false, 0o666);
      } catch (err) {
        this.throwIfOpenAt2Unavailable(
          target.sandboxBasePath,
          "openWrite",
          err,
        );
        this.throwOpenAt2PathError(path, err);
      }
      let created = false;
      try {
        try {
          await writeFileByFd(fd!, data);
        } finally {
          await closeFd(fd!);
        }
        target.root.renameNoReplace(temp, target.rel);
        created = true;
      } catch (err) {
        this.throwOpenAt2PathError(path, err);
      } finally {
        if (!created) {
          try {
            target.root.unlink(temp);
          } catch {}
        }
      }
    });

  writeFileDelta = async (..._args) => {
    const [path, content, options = {}] = _args as [
      string,
      string | Buffer,
      { baseContents?: string; minLength?: number; saveLast?: boolean },
    ];
    this.assertWritable(path);
    const { baseContents, minLength = 1024, saveLast } = options;
    if (
      typeof content !== "string" ||
      typeof baseContents !== "string" ||
      content.length <= minLength
    ) {
      await this.writeFile(path, content, saveLast);
      return;
    }
    if (baseContents === content) {
      return;
    }
    if (!baseContents.length || !content.length) {
      await this.writeFile(path, content, saveLast);
      return;
    }
    const patch = make_patch(baseContents, content);
    const sha = createHash("sha256")
      .update(Buffer.from(baseContents, "utf8"))
      .digest("hex");
    await this.writeFile(
      path,
      {
        patch,
        sha256: sha,
      },
      saveLast,
    );
  };

  /*
  Save the text of a synced text file, but only over bytes that the document's
  history already has. Anything else on disk was written from the outside (a
  terminal, an agent, a restore) and isn't in the document yet; then nothing
  is written and the answer is "outside".

  The decision and the write are one step under the path's lock. (A program in
  the project doesn't take that lock: what it writes in the moment between the
  two is still lost.)
  */
  saveSyncedFile = async (
    path: string,
    data: string | PatchWriteRequest,
    options: SaveSyncedFileOptions,
  ): Promise<SaveSyncedFileResult> => {
    this.assertWritable(path);
    const { sha256: hash, epoch, seq, proven, heads } = options;
    const recordPath = await this.canonicalSyncFsPath(path);
    const saved = (): SaveSyncedFileResult => {
      globalSyncFsService.forgetWrittenFile(recordPath);
      const record = globalSyncFsService.getSavedFile(recordPath);
      if (
        !proven &&
        record?.sha256 === hash &&
        record.epoch === epoch &&
        record.version != null
      ) {
        // it is known already which version these bytes are
        return { status: "saved" };
      }
      globalSyncFsService.setSavedFile(recordPath, {
        sha256: hash,
        epoch,
        seq,
        ...(proven ? { version: "seq" as const, heads } : {}),
        time: Date.now(),
      });
      return { status: "saved" };
    };
    const attempt = async (): Promise<
      SaveSyncedFileResult | { status: "unknown" }
    > => {
      let current: Buffer | undefined;
      try {
        current = (await this.readFileIgnoringLock(path)) as Buffer;
      } catch (err: any) {
        if (err?.code !== "ENOENT") throw err;
      }
      if (current != null) {
        const disk = sha256(current);
        if (disk === hash) return saved();
        const record = globalSyncFsService.getSavedFile(recordPath);
        if (record?.sha256 !== disk || record.epoch !== epoch) {
          return { status: "unknown" };
        }
        if (record.version === "entry" && seq < record.seq) {
          // An outside change that is in the history, but not in this text.
          return { status: "outside", sha256: disk, entry: record.heads?.[0] };
        }
      }
      let text: string;
      if (typeof data === "string") {
        text = data;
      } else {
        if (current == null || sha256(current) !== data.sha256) {
          return { status: "resend" };
        }
        const [patched, clean] = apply_patch(
          (typeof data.patch === "string"
            ? JSON.parse(data.patch)
            : data.patch) as CompressedPatch,
          current.toString("utf8"),
        );
        if (!clean) return { status: "resend" };
        text = patched;
      }
      if (sha256(text) !== hash) {
        if (typeof data !== "string") return { status: "resend" };
        const err: NodeJS.ErrnoException = new Error(
          "the text to save doesn't have the given hash",
        );
        err.code = "EINVAL";
        throw err;
      }
      await this.writeFileUnlocked(path, text, true);
      return saved();
    };

    // Reading the history takes too long for doing it while the path is
    // locked, so the file can change again meanwhile.
    for (let i = 0; i < 3; i++) {
      const result = await this.withMutationLocks([path], attempt);
      if (result.status !== "unknown") return result;
      const taken = await globalSyncFsService.takeIn(
        recordPath,
        {
          // never from the caller: the history is this project's
          project_id: this.host,
          syncPath: await this.canonicalSyncIdentityPath(path),
          history_epoch: epoch,
          doctype: { type: "string" },
          containmentBase: await this.watchContainmentBase(path),
        },
        { forPage: true },
      );
      if (taken.status === "unproven") {
        return { status: "outside", sha256: taken.sha256 };
      }
      if (taken.status === "failed") break;
    }
    const err: NodeJS.ErrnoException = new Error(
      "the file changes on disk, and it was not possible to compare it with the document's history",
    );
    err.code = "EAGAIN";
    throw err;
  };

  // Heartbeat indicating a client is actively editing this path.
  syncFsWatch = async (
    path: string,
    active: boolean = true,
    info?: {
      project_id?: string;
      history_epoch?: number;
      doctype?: any;
      watchDebounce?: number;
    },
  ): Promise<void> => {
    const watchPath = await this.canonicalSyncFsPath(path);
    const syncPath = await this.canonicalSyncIdentityPath(path);
    const project_id = info?.project_id ?? this.host;
    await globalSyncFsService.heartbeat(watchPath, active, {
      project_id,
      syncPath,
      history_epoch: info?.history_epoch,
      doctype: info?.doctype,
      watchDebounce: info?.watchDebounce,
      containmentBase: await this.watchContainmentBase(path),
    });
  };

  syncFsReconcile = async (
    path: string,
    info?: {
      project_id?: string;
      history_epoch?: number;
      doctype?: any;
    },
  ): Promise<void> => {
    const watchPath = await this.canonicalSyncFsPath(path);
    const syncPath = await this.canonicalSyncIdentityPath(path);
    const project_id = info?.project_id ?? this.host;
    await globalSyncFsService.reconcile(watchPath, {
      project_id,
      syncPath,
      history_epoch: info?.history_epoch,
      doctype: info?.doctype,
      containmentBase: await this.watchContainmentBase(path),
    });
  };

  private notifySyncFsLocalWrite = async (
    path: string,
    content: string,
  ): Promise<void> => {
    try {
      const watchPath = await this.canonicalSyncFsPath(path);
      globalSyncFsService.recordLocalWrite(watchPath, content, true);
    } catch {}
  };

  private notifySyncFsLocalDelete = async (path: string): Promise<void> => {
    try {
      const watchPath = await this.canonicalSyncFsPath(path);
      await globalSyncFsService.recordLocalDelete(watchPath);
    } catch {}
  };
}

// Shared watcher instance per process.
// TODO: location below is TEMPORARY -- just need something stable for now
// sync-fs.sqlite was the store before snapshots were pruned: it kept every
// file ever opened (GBs on busy hosts). Start a new file instead of cleaning
// it up in place, carry its small fs_heads cache over, and then delete it in
// the background.
const LEGACY_SYNC_FS_STORE_REMOVE_DELAY_MS = 10 * 60_000;
const globalSyncFsStore = process.env.COCALC_TEST_MODE
  ? new SyncFsWatchStore()
  : new SyncFsWatchStore(join(data, "sync-fs-snapshots.sqlite"));
const globalSyncFsService = new SyncFsService(globalSyncFsStore);
if (!process.env.COCALC_TEST_MODE) {
  const legacyStore = join(data, "sync-fs.sqlite");
  // Only once fs_heads are safely carried over (or there is no old store):
  // after a failure the old store stays, and the next start tries again.
  void carryOverFsHeads(globalSyncFsStore, legacyStore)
    .then(() =>
      removeSnapshotStoreLater(
        legacyStore,
        LEGACY_SYNC_FS_STORE_REMOVE_DELAY_MS,
      ),
    )
    .catch((err) => {
      logger.warn("unable to carry sync-fs fs_heads over", { err: `${err}` });
    });
}
globalSyncFsService.on("error", (err) => {
  logger.error("sync-fs-service error", err);
});

export class SandboxError extends Error {
  code: string;
  errno: number;
  syscall: string;
  path: string;
  constructor(mesg: string, { code, errno, syscall, path }) {
    super(mesg);
    this.code = code;
    this.errno = errno;
    this.syscall = syscall;
    this.path = path;
  }
}

function capTimeout(options, max: number) {
  if (options == null) {
    return { timeout: max };
  }

  let timeout;
  try {
    timeout = parseFloat(options.timeout);
  } catch {
    return { ...options, timeout: max };
  }
  if (!isFinite(timeout)) {
    return { ...options, timeout: max };
  }
  return { ...options, timeout: Math.min(timeout, max) };
}

function isPatchRequest(data: unknown): data is PatchWriteRequest {
  if (data == null || typeof data !== "object") {
    return false;
  }
  if (Buffer.isBuffer(data)) {
    return false;
  }
  const candidate = data as PatchWriteRequest & { [key: string]: unknown };
  return (
    typeof candidate.patch !== "undefined" &&
    typeof candidate.sha256 === "string"
  );
}
