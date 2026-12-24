/*
Tests are in

packages/backend/conat/files/test/local-path.test.ts

*/

import {
  ConatError,
  type Client,
  type AuthenticatedCaller,
} from "@cocalc/conat/core/client";
import { encode, DataEncoding } from "@cocalc/conat/core/codec";
import { MutationReceipts, type MutationState } from "./mutation-receipts";
import {
  watchServer,
  watchClient,
  type WatchIterator,
} from "@cocalc/conat/files/watch";
import listing, {
  type Listing,
  type FileTypeLabel,
  type Files,
} from "./listing";
import { isValidUUID } from "@cocalc/util/misc";
import type {
  BoardHistoryAction,
  BoardHistoryCause,
} from "@cocalc/util/board/history-unloadable";
import { reuseInFlight } from "@cocalc/util/reuse-in-flight";
import TTL from "@isaacs/ttlcache";
import { getLogger } from "@cocalc/conat/logger";
import { make_patch } from "@cocalc/util/dmp";
import type { CompressedPatch } from "@cocalc/util/dmp";
import sha256js from "sha256";
import { delay } from "awaiting";
import { FsAdmission, withFsAdmission } from "./fs-admission";
import {
  FILE_HASH_TIMEOUT_MS,
  FileChunkLimiter,
  sharedFileChunkLimiter,
  validateFileChunkWrite,
  validateFileRange,
  type FileChunkWriteOptions,
  type FileChunkWriteResult,
  type FileHashResult,
  type FileRangeOptions,
  type FileRangeResult,
} from "./chunked-transfer";

const logger = getLogger("files:fs");

export const DEFAULT_FILE_SERVICE = "fs";
export const VIEWER_FILE_SERVICE = "fs-viewer";
export const SHARE_FILE_SERVICE = "fs-share";

export interface FileWriteReceipts {
  reserveWrite: () => Promise<string>;
  writeReceiptStatus: (id: string) => Promise<MutationState | "unknown">;
  writeFileWithReceipt: (
    id: string,
    path: string,
    data: string | Buffer | PatchWriteRequest,
    saveLast?: boolean,
  ) => Promise<void>;
}

type FileRequestContext = { subject?: string; caller?: AuthenticatedCaller };
type FilesystemWithReceiptMethods = Filesystem &
  FileWriteReceipts &
  FileRequestContext;

function writeReceiptScope(context: FileRequestContext): string {
  const authority = context.caller?.file_mutation_authority;
  if (!authority || !/^[a-f0-9]{64}$/.test(authority) || !context.subject)
    throw new ConatError(
      "write receipts require an authenticated scoped host key",
      { code: 403 },
    );
  return `${authority}:${context.subject}`;
}

export interface ExecOutput {
  stdout: Buffer;
  stderr: Buffer;
  code: number | null;
  // true if terminated early due to output size or time
  truncated?: boolean;
}

export interface RipgrepOptions {
  options?: string[];
  darwin?: string[];
  linux?: string[];
  timeout?: number;
  maxSize?: number;
}

export interface FindOptions {
  timeout?: number;
  // all safe whitelisted options to the find command
  options?: string[];
  darwin?: string[];
  linux?: string[];
  maxSize?: number;
}

export interface FdOptions {
  pattern?: string;
  options?: string[];
  darwin?: string[];
  linux?: string[];
  timeout?: number;
  maxSize?: number;
}

export interface DustOptions {
  options?: string[];
  darwin?: string[];
  linux?: string[];
  timeout?: number;
  maxSize?: number;
}

export interface DuOptions {
  options?: string[];
  darwin?: string[];
  linux?: string[];
  timeout?: number;
  maxSize?: number;
}

export interface OuchOptions {
  cwd?: string;
  options?: string[];
  timeout?: number;
}

export const OUCH_FORMATS = [
  "zip",
  "7z",
  "tar.gz",
  "tar.xz",
  "tar.bz",
  "tar.bz2",
  "tar.bz3",
  "tar.lz4",
  "tar.sz",
  "tar.zst",
  "tar.br",
];

export type TextEncoding = "utf8" | "utf-8";

/**
 * Payload for writeFile when sending a diff instead of the full file.
 * The client computes a compressed patch (see util/dmp.ts) against the
 * current on-disk contents and includes the corresponding SHA-256 hash.
 * The backend will only apply the patch if the hash matches; otherwise
 * callers should retry with the full file contents.
 */
export interface PatchWriteRequest {
  patch: CompressedPatch | string;
  sha256: string;
  encoding?: TextEncoding;
}

export interface WriteFileDeltaOptions {
  baseContents?: string;
  saveLast?: boolean;
  minLength?: number;
}

/** What a page says about the text it saves (see saveSyncedFile). */
export interface SaveSyncedFileOptions {
  // of the UTF-8 bytes of the whole text
  sha256: string;
  // The history epoch, and the seq up to which this text has all messages.
  epoch: number;
  seq: number;
  // The text is exactly the value of the history up to seq (see file-proof.ts
  // in @cocalc/sync).
  proven?: boolean;
  // the heads of the history that this value consists of
  heads?: string[];
}

export type SaveSyncedFileResult =
  | { status: "saved" }
  // The difference doesn't fit the file: send the whole text.
  | { status: "resend" }
  // Nothing was written, since the file has other bytes (of this sha256) than
  // the last save left there. They are in the history as this entry, but not
  // in the text that was to be saved. Without entry they aren't in the
  // history: it isn't known which version of the document was in the file.
  | { status: "outside"; sha256: string; entry?: string };

export interface JupyterImportIpynbResult {
  ipynb: object;
}

export interface JupyterSaveIpynbResult extends JupyterImportIpynbResult {
  bytes: number;
  converted: boolean;
  // The file as written: its sha1 and modification time, so that whoever
  // saved can record the save and no client mistakes it for an external edit.
  sha1?: string;
  // sha256 of the bytes written: the base for the next conditional save
  sha256?: string;
  mtimeMs?: number;
}

// A conditional notebook save (see saveJupyterIpynb in
// jupyter/ipynb/filesystem.ts): exactly one of these.  Refused with code
// ETAG_MISMATCH (writing nothing) unless:
// - ifDiskSha256: the file exists and the sha256 of its bytes is one of these;
// - createOnly: the file doesn't exist (it is created, never replaced).
export interface JupyterSaveIpynbCondition {
  ifDiskSha256?: string[];
  createOnly?: boolean;
}

export interface FilesystemJupyterHandlers {
  importIpynb: (opts: {
    subject: string;
    ipynb: object;
  }) => Promise<JupyterImportIpynbResult>;
  saveIpynb: (opts: {
    subject: string;
    path: string;
    ipynb: object;
    fs: Filesystem;
    condition?: JupyterSaveIpynbCondition;
  }) => Promise<JupyterSaveIpynbResult>;
}

// A Sagebrush board (.board.json) open on the project host: its live
// document is the syncdb at syncdbPath, which the host loads from the file,
// saves to it and keeps in step with it.
export interface BoardOpenResult {
  // The file, as the host names it, and its syncdb's path.
  path: string;
  syncdbPath: string;
  // "missing": there is no file, or it was deleted or moved while open, and
  // the host never writes it again. "too-large": the file or the document
  // is over the editable limits, so the host neither loads nor saves it.
  // "history-unloadable": the board's edit history could not be loaded and
  // was not rebuilt from the file (cause says why; bounded history plan
  // H1b-4).
  state: "ok" | "invalid" | "missing" | "too-large" | "history-unloadable";
  // Why the state is not "ok".
  message?: string;
  // The file's size when last read or written (state "ok"), or its size
  // (state "too-large").
  bytes?: number;
  // state "history-unloadable": why, and what the user can do instead
  // (links to path only, never its content), with the docs page's slug.
  cause?: BoardHistoryCause;
  actions?: BoardHistoryAction[];
  docs?: string;
  // state "ok": the history could not be loaded and was rebuilt from the
  // file (in history_epoch), by this host or another; shown once per epoch.
  recovered?: { reason: string; time?: number; history_epoch: number };
}

export interface FilesystemBoardHandlers {
  // Start (or keep alive) the board's host; call again while the board is
  // shown. The host stops a while after the last call, saving first.
  open: (opts: {
    subject: string;
    path: string;
    fs: Filesystem;
  }) => Promise<BoardOpenResult>;
  // Save the board to its file now, if it changed.
  save: (opts: {
    subject: string;
    path: string;
    fs: Filesystem;
  }) => Promise<BoardOpenResult>;
}

export interface CopyOptions {
  dereference?: boolean;
  errorOnExist?: boolean;
  force?: boolean;
  preserveTimestamps?: boolean;
  recursive?: boolean;
  verbatimSymlinks?: boolean;
  // if true, will try to use copy-on-write - this spawns the operating system '/usr/bin/cp' command.
  reflink?: boolean;
  // when using /usr/bin/cp:
  timeout?: number;
}

export interface RemoveOptions {
  recursive?: boolean;
  force?: boolean;
  sudo?: boolean;
}

export interface RemoveDirOptions {
  recursive?: boolean;
  sudo?: boolean;
}

export interface FileDescription {
  mime: string;
  snippet?: string;
}

export interface Filesystem {
  close?: () => void | Promise<void>;
  appendFile: (path: string, data: string | Buffer, encoding?) => Promise<void>;
  chmod: (path: string, mode: string | number) => Promise<void>;
  constants: () => Promise<{ [key: string]: number }>;
  copyFile: (src: string, dest: string) => Promise<void>;
  describeFile: (path: string) => Promise<FileDescription>;

  cp: (
    // NOTE!: we also support any array of src's unlike node's cp;
    // however, when src is an array, the target *must* be a directory and this works like
    // /usr/bin/cp, where files are copied INTO that target.
    // When src is a string, this is just normal node cp behavior.
    src: string | string[],
    dest: string,
    options?: CopyOptions,
  ) => Promise<void>;
  exists: (path: string) => Promise<boolean>;
  link: (existingPath: string, newPath: string) => Promise<void>;
  lstat: (path: string) => Promise<IStats>;
  mkdir: (path: string, options?) => Promise<void>;

  // move from fs-extra -- https://github.com/jprichardson/node-fs-extra/blob/HEAD/docs/move.md
  move: (
    src: string | string[],
    dest: string,
    options?: { overwrite?: boolean },
  ) => Promise<void>;

  readFile: (
    path: string,
    encoding?: string,

    // If lock is given then any other client that tries to read from this
    // for lock ms after the lock is created will get an exception with code='LOCK'.
    // This is an extension to node's fs.readFile that is very useful when
    // initializing realtime sync clients.  It makes it so we can have several
    // clients all try to read at the same time, and exactly one wins.
    lock?: number,
  ) => Promise<string | Buffer>;
  // lockFile is exactly like readFile with the lock parameter, but
  // it lets you lock (or unlock) a file without actually reading it.
  lockFile: (path: string, lock?: number) => Promise<void>;
  readdir(path: string, options?): Promise<string[]>;
  readdir(path: string, options: { withFileTypes?: false }): Promise<string[]>;
  readdir(path: string, options: { withFileTypes: true }): Promise<IDirent[]>;
  readlink: (path: string) => Promise<string>;
  realpath: (path: string) => Promise<string>;
  canonicalSyncFsPath?: (path: string) => Promise<string>;
  canonicalSyncIdentityPath?: (path: string) => Promise<string>;
  syncFsReconcile?: (
    path: string,
    info?: {
      project_id?: string;
      doctype?: any;
      history_epoch?: number;
    },
  ) => Promise<void>;
  rename: (oldPath: string, newPath: string) => Promise<void>;
  rm: (path: string | string[], options?: RemoveOptions) => Promise<void>;
  rmdir: (path: string, options?: RemoveDirOptions) => Promise<void>;
  stat: (path: string) => Promise<IStats>;
  symlink: (target: string, path: string) => Promise<void>;
  truncate: (path: string, len?: number) => Promise<void>;
  unlink: (path: string) => Promise<void>;
  utimes: (
    path: string,
    atime: number | string | Date,
    mtime: number | string | Date,
  ) => Promise<void>;
  // for lock see docs for readFile above
  writeFile: (
    path: string,
    data: string | Buffer | PatchWriteRequest,
    saveLast?: boolean,
  ) => Promise<void>;
  writeFileDelta: (
    path: string,
    content: string | Buffer,
    options?: WriteFileDeltaOptions,
  ) => Promise<void>;
  // Save the text of a synced file, never over an outside change that its
  // history doesn't have.
  saveSyncedFile?: (
    path: string,
    data: string | PatchWriteRequest,
    options: SaveSyncedFileOptions,
  ) => Promise<SaveSyncedFileResult>;
  // These are optional on the underlying local Filesystem implementation, but
  // required on FilesystemClient below. Every writable Conat file service must
  // implement them on the always-on project-host/storage data plane. Never
  // delegate document load/save operations to the project compute container:
  // users must be able to edit and save files while compute is stopped.
  jupyterImportIpynb?: (ipynb: object) => Promise<JupyterImportIpynbResult>;
  jupyterSaveIpynb?: (
    path: string,
    ipynb: object,
    condition?: JupyterSaveIpynbCondition,
  ) => Promise<JupyterSaveIpynbResult>;
  boardOpen?: (path: string) => Promise<BoardOpenResult>;
  boardSave?: (path: string) => Promise<BoardOpenResult>;
  // Signal interest in a file so the backend can keep a shared watcher alive.
  // active=false drops interest immediately; otherwise the backend prunes stale
  // interest after COCALC_SYNC_FS_HEARTBEAT_TTL_MS (default 60s).
  // The backend also enforces a shared active-path cap via
  // COCALC_SYNC_FS_MAX_ACTIVE_PATHS to prevent runaway retention.
  // Optional metadata can be sent to help the backend map to patch streams.
  syncFsWatch: (
    path: string,
    active?: boolean,
    info?: {
      project_id?: string;
      doctype?: any;
      history_epoch?: number;
      watchDebounce?: number;
    },
  ) => Promise<void>;
  // todo: typing
  watch: (path: string, options?) => Promise<WatchIterator>;

  // compression
  ouch: (args: string[], options?: OuchOptions) => Promise<ExecOutput>;

  // We add very little to the Filesystem api, but we have to add
  // a sandboxed "find" command, since it is a 1-call way to get
  // arbitrary directory listing info, which is just not possible
  // with the fs API, but required in any serious application.
  // find -P {path} -maxdepth 1 -mindepth 1 -printf {printf}
  // For security reasons, this does not support all find arguments,
  // and can only use limited resources.
  find: (path: string, options?: FindOptions) => Promise<ExecOutput>;
  getListing: (path: string) => Promise<{ files: Files; truncated?: boolean }>;

  // Convenience function that uses the find and stat support to
  // provide all files in a directory by using tricky options to find,
  // and ensuring they are used by stat in a consistent way for updates.
  listing?: (path: string) => Promise<Listing>;

  // fd is a rust rewrite of find that is extremely fast at finding
  // files that match an expression.
  fd: (path: string, options?: FdOptions) => Promise<ExecOutput>;

  // dust is an amazing disk space tool
  dust: (path: string, options?: DustOptions) => Promise<ExecOutput>;

  // du is the canonical backend primitive for quota-facing usage scans.
  du: (path: string, options?: DuOptions) => Promise<ExecOutput>;

  // We add ripgrep, as a 1-call way to very efficiently search in files
  // directly on whatever is serving files.
  // For security reasons, this does not support all ripgrep arguments,
  // and can only use limited resources.
  ripgrep: (
    path: string,
    pattern: string,
    options?: RipgrepOptions,
  ) => Promise<ExecOutput>;

  rustic: (args: string[]) => Promise<ExecOutput>;

  // Bounded chunked transfer (see chunked-transfer.ts): optional on the
  // underlying implementation; the fs services validate the bounds, limit
  // concurrency and refuse (ENOSYS) when the implementation lacks them.
  // A ranged read of a regular file: at most FILE_CHUNK_MAX_BYTES.
  readFileRange?: (
    path: string,
    options: FileRangeOptions,
  ) => Promise<FileRangeResult>;
  // Write a chunk at offset (at most the current size; creates the file at
  // offset 0): at most FILE_CHUNK_MAX_BYTES.
  writeFileChunk?: (
    path: string,
    options: FileChunkWriteOptions,
  ) => Promise<FileChunkWriteResult>;
  // sha256 and size of a whole regular file, computed by the server.
  sha256File?: (path: string) => Promise<FileHashResult>;
}

function notImplemented(method: string): NodeJS.ErrnoException {
  const err = new Error(
    `ENOSYS: ${method} is not supported by this filesystem`,
  ) as NodeJS.ErrnoException;
  err.code = "ENOSYS";
  return err;
}

async function readFileRangeVia(
  filesystem: Filesystem,
  path: string,
  options: unknown,
): Promise<FileRangeResult> {
  const range = validateFileRange(options);
  if (typeof filesystem.readFileRange !== "function") {
    throw notImplemented("readFileRange");
  }
  return await filesystem.readFileRange(path, range);
}

interface IDirent {
  name: string;
  parentPath: string;
  path: string;
  type?: number;
}

const DIRENT_TYPES = {
  0: "UNKNOWN",
  1: "FILE",
  2: "DIR",
  3: "LINK",
  4: "FIFO",
  5: "SOCKET",
  6: "CHAR",
  7: "BLOCK",
};

class Dirent {
  constructor(
    public name: string,
    public parentPath: string,
    public path: string,
    public type: number,
  ) {}
  isFile = () => DIRENT_TYPES[this.type] == "FILE";
  isDirectory = () => DIRENT_TYPES[this.type] == "DIR";
  isSymbolicLink = () => DIRENT_TYPES[this.type] == "LINK";
  isFIFO = () => DIRENT_TYPES[this.type] == "FIFO";
  isSocket = () => DIRENT_TYPES[this.type] == "SOCKET";
  isCharacterDevice = () => DIRENT_TYPES[this.type] == "CHAR";
  isBlockDevice = () => DIRENT_TYPES[this.type] == "BLOCK";
}

interface IStats {
  dev: number;
  ino: number;
  mode: number;
  nlink: number;
  uid: number;
  gid: number;
  rdev: number;
  size: number;
  blksize: number;
  blocks: number;
  atimeMs: number;
  mtimeMs: number;
  ctimeMs: number;
  birthtimeMs: number;
  atime: Date;
  mtime: Date;
  ctime: Date;
  birthtime: Date;
}

export class Stats {
  dev: number;
  ino: number;
  mode: number;
  nlink: number;
  uid: number;
  gid: number;
  rdev: number;
  size: number;
  blksize: number;
  blocks: number;
  atimeMs: number;
  mtimeMs: number;
  ctimeMs: number;
  birthtimeMs: number;
  atime: Date;
  mtime: Date;
  ctime: Date;
  birthtime: Date;

  constructor(private constants: { [key: string]: number }) {}

  isSymbolicLink = () =>
    (this.mode & this.constants.S_IFMT) === this.constants.S_IFLNK;

  isFile = () => (this.mode & this.constants.S_IFMT) === this.constants.S_IFREG;

  isDirectory = () =>
    (this.mode & this.constants.S_IFMT) === this.constants.S_IFDIR;

  isBlockDevice = () =>
    (this.mode & this.constants.S_IFMT) === this.constants.S_IFBLK;

  isCharacterDevice = () =>
    (this.mode & this.constants.S_IFMT) === this.constants.S_IFCHR;

  isFIFO = () => (this.mode & this.constants.S_IFMT) === this.constants.S_IFIFO;

  isSocket = () =>
    (this.mode & this.constants.S_IFMT) === this.constants.S_IFSOCK;

  get type(): FileTypeLabel {
    switch (this.mode & this.constants.S_IFMT) {
      case this.constants.S_IFLNK:
        return "l";
      case this.constants.S_IFREG:
        return "f";
      case this.constants.S_IFDIR:
        return "d";
      case this.constants.S_IFBLK:
        return "b";
      case this.constants.S_IFCHR:
        return "c";
      case this.constants.S_IFSOCK:
        return "s";
      case this.constants.S_IFIFO:
        return "p";
    }
    return "f";
  }
}

interface Options {
  service: string;
  client: Client;
  fs: (subject?: string) => Promise<Filesystem>;
  // project-id: if given, ONLY serve files for this one project, and the
  // path must be the home of the project
  // If not given, serves files for all projects.
  project_id?: string;
  onMutation?: (opts: {
    subject: string;
    op: string;
    path?: string;
  }) => void | Promise<void>;
  jupyter: FilesystemJupyterHandlers;
  // Board hosts; without them, board calls fail as not implemented.
  board?: FilesystemBoardHandlers;
  // Concurrency limit for chunk operations (default: shared by the process).
  chunkLimiter?: FileChunkLimiter;
}

interface ReadOnlyOptions {
  service: string;
  client: Client;
  fs: (subject?: string) => Promise<Filesystem>;
  project_id?: string;
  cacheTtlMs?: number;
  // Concurrency limit for chunk operations (default: shared by the process).
  chunkLimiter?: FileChunkLimiter;
}

export type ReadOnlyFilesystem = Pick<
  Filesystem,
  | "constants"
  | "describeFile"
  | "exists"
  | "getListing"
  | "lstat"
  | "readFile"
  | "readFileRange"
  | "readdir"
  | "readlink"
  | "realpath"
  | "stat"
> &
  Pick<Required<Filesystem>, "canonicalSyncIdentityPath">;

const DEFAULT_READ_ONLY_FILESYSTEM_CACHE_TTL_MS = 60_000;

function rejectReadOnlyLock(lock: unknown): void {
  if (lock == null || lock === 0) return;
  const err = new Error(
    "read-only filesystem does not support read locks",
  ) as Error & { code?: string };
  err.code = "EACCES";
  throw err;
}

export async function fsReadOnlyServer({
  service,
  fs: fs0,
  client,
  project_id,
  cacheTtlMs = DEFAULT_READ_ONLY_FILESYSTEM_CACHE_TTL_MS,
  chunkLimiter = sharedFileChunkLimiter,
}: ReadOnlyOptions) {
  const resolvedClient = requireClient(client, "fsReadOnlyServer");
  const subject = project_id
    ? `${service}.project-${project_id}.>`
    : `${service}.>`;

  logger.debug("fsReadOnlyServer: ", { subject, service });

  const closeFilesystem = (filesystem: Filesystem) => {
    try {
      void filesystem.close?.();
    } catch {}
  };
  const cache = new TTL<string, Filesystem>({
    ttl: cacheTtlMs,
    dispose: closeFilesystem,
  });
  const fs = reuseInFlight(async (subject) => {
    if (!cache.has(subject)) {
      cache.set(subject, await fs0(subject));
    }
    return cache.get(subject)!;
  });

  const sub = await resolvedClient.service<
    ReadOnlyFilesystem & { subject?: string }
  >(subject, {
    async constants(): Promise<{ [key: string]: number }> {
      return await (await fs(this.subject)).constants();
    },
    async describeFile(path: string): Promise<FileDescription> {
      return await (await fs(this.subject)).describeFile(path);
    },
    async exists(path: string): Promise<boolean> {
      return await (await fs(this.subject)).exists(path);
    },
    async getListing(path: string) {
      return await (await fs(this.subject)).getListing(path);
    },
    async lstat(path: string): Promise<IStats> {
      return await (await fs(this.subject)).lstat(path);
    },
    async readFile(path: string, encoding?, lock?) {
      rejectReadOnlyLock(lock);
      return await (await fs(this.subject)).readFile(path, encoding);
    },
    async readFileRange(path: string, options: FileRangeOptions) {
      const range = validateFileRange(options);
      // read-only services share their own, smaller per-project budget
      return await chunkLimiter.run(
        { subject: this.subject, serviceClass: "read-only" },
        async () => readFileRangeVia(await fs(this.subject), path, range),
      );
    },
    async readdir(path: string, options?) {
      const files = await (await fs(this.subject)).readdir(path, options);
      if (!options?.withFileTypes) {
        return files;
      }
      return files.map((x) => {
        // @ts-ignore
        return { ...x, type: x[Object.getOwnPropertySymbols(x)[0]] };
      });
    },
    async readlink(path: string) {
      return await (await fs(this.subject)).readlink(path);
    },
    async realpath(path: string) {
      return await (await fs(this.subject)).realpath(path);
    },
    async canonicalSyncIdentityPath(path: string) {
      const filesystem = await fs(this.subject);
      if (typeof filesystem.canonicalSyncIdentityPath === "function") {
        return await filesystem.canonicalSyncIdentityPath(path);
      }
      if (typeof filesystem.realpath === "function") {
        try {
          return await filesystem.realpath(path);
        } catch {
          return path;
        }
      }
      return path;
    },
    async stat(path: string): Promise<IStats> {
      const s = await (await fs(this.subject)).stat(path);
      return {
        ...s,
        atime: new Date(s.atime),
        mtime: new Date(s.mtime),
        ctime: new Date(s.ctime),
        birthtime: new Date(s.birthtime),
      };
    },
  });

  return {
    invalidateSubject: (subject?: string) => {
      if (!subject) return;
      cache.delete(subject);
    },
    invalidateAll: () => {
      cache.clear();
    },
    close: () => {
      cache.clear();
      cache.cancelTimer();
      sub.close();
    },
  };
}

export async function fsServer({
  service,
  fs: fs0,
  client,
  project_id,
  onMutation,
  jupyter,
  board,
  chunkLimiter = sharedFileChunkLimiter,
}: Options) {
  const resolvedClient = requireClient(client, "fsServer");
  if (jupyter == null) {
    throw Error("fsServer requires filesystem Jupyter handlers");
  }
  const subject = project_id
    ? `${service}.project-${project_id}`
    : `${service}.*`;

  logger.debug("fsServer: ", { subject, service });

  const watches: { [subject: string]: any } = {};
  const receipts = new MutationReceipts({
    maxEntries: 256,
    maxPerScope: 32,
    retentionMs: 120_000,
  });

  // It is extremely important to only have one copy of each
  // Filesystem for each subject, since ths Filesystem does
  // locking and coordination with clients.  Hence this cache,
  // given that fs(...) is called separately in all functions
  // below.  Any ttl cache is natural because this cache is used
  // for locks, which are short lived.
  const closeFilesystem = (filesystem: Filesystem) => {
    try {
      void filesystem.close?.();
    } catch {}
  };
  const cache = new TTL<string, Filesystem>({
    ttl: 60 * 1000 * 60,
    dispose: closeFilesystem,
  });
  const fs = reuseInFlight(async (subject) => {
    if (!cache.has(subject)) {
      cache.set(subject, await fs0(subject));
    }
    return cache.get(subject)!;
  });

  const reportMutation = async (
    subject: string | undefined,
    op: string,
    path?: string,
  ) => {
    if (!onMutation || !subject) return;
    try {
      await onMutation({ subject, op, path });
    } catch (err) {
      logger.debug("fsServer onMutation failed", {
        subject,
        op,
        err: `${err}`,
      });
    }
  };

  logger.debug("fsServer: starting subscription to ", subject);
  const admission = new FsAdmission({
    projectIdOf: (subject) => subject.match(/\.project-([^.]+)$/)?.[1],
  });
  const sub = await resolvedClient.service<FilesystemWithReceiptMethods>(
    subject,
    withFsAdmission(
      {
        async appendFile(path: string, data: string | Buffer, encoding?) {
          await (await fs(this.subject)).appendFile(path, data, encoding);
          void reportMutation(this.subject, "appendFile", path);
        },
        async chmod(path: string, mode: string | number) {
          await (await fs(this.subject)).chmod(path, mode);
          void reportMutation(this.subject, "chmod", path);
        },
        async constants(): Promise<{ [key: string]: number }> {
          return await (await fs(this.subject)).constants();
        },
        async copyFile(src: string, dest: string) {
          await (await fs(this.subject)).copyFile(src, dest);
          void reportMutation(this.subject, "copyFile", dest);
        },
        async describeFile(path: string): Promise<FileDescription> {
          return await (await fs(this.subject)).describeFile(path);
        },
        async cp(src: string | string[], dest: string, options?) {
          await (await fs(this.subject)).cp(src, dest, options);
          void reportMutation(this.subject, "cp", dest);
        },
        async dust(path: string, options?: DustOptions) {
          return await (await fs(this.subject)).dust(path, options);
        },
        async du(path: string, options?: DuOptions) {
          return await (await fs(this.subject)).du(path, options);
        },
        async exists(path: string): Promise<boolean> {
          return await (await fs(this.subject)).exists(path);
        },
        async fd(path: string, options?: FdOptions) {
          return await (await fs(this.subject)).fd(path, options);
        },
        async find(path: string, options?: FindOptions) {
          return await (await fs(this.subject)).find(path, options);
        },
        async getListing(path: string) {
          return await (await fs(this.subject)).getListing(path);
        },
        async link(existingPath: string, newPath: string) {
          await (await fs(this.subject)).link(existingPath, newPath);
          void reportMutation(this.subject, "link", newPath);
        },
        async lstat(path: string): Promise<IStats> {
          return await (await fs(this.subject)).lstat(path);
        },
        async mkdir(path: string, options?) {
          await (await fs(this.subject)).mkdir(path, options);
          void reportMutation(this.subject, "mkdir", path);
        },
        async ouch(args: string[], options?: OuchOptions) {
          return await (await fs(this.subject)).ouch(args, options);
        },
        async readFile(path: string, encoding?, lock?) {
          return await (await fs(this.subject)).readFile(path, encoding, lock);
        },
        async readFileRange(path: string, options: FileRangeOptions) {
          const range = validateFileRange(options);
          return await chunkLimiter.run(
            {
              subject: this.subject,
              caller: this.caller?.file_mutation_authority,
            },
            async () => readFileRangeVia(await fs(this.subject), path, range),
          );
        },
        async writeFileChunk(path: string, options: FileChunkWriteOptions) {
          const chunk = validateFileChunkWrite(options);
          const result = await chunkLimiter.run(
            {
              subject: this.subject,
              caller: this.caller?.file_mutation_authority,
            },
            async () => {
              const filesystem = await fs(this.subject);
              if (typeof filesystem.writeFileChunk !== "function") {
                throw notImplemented("writeFileChunk");
              }
              return await filesystem.writeFileChunk(path, chunk);
            },
          );
          void reportMutation(this.subject, "writeFileChunk", path);
          return result;
        },
        async sha256File(path: string) {
          return await chunkLimiter.run(
            {
              subject: this.subject,
              caller: this.caller?.file_mutation_authority,
              timeoutMs: FILE_HASH_TIMEOUT_MS,
            },
            async () => {
              const filesystem = await fs(this.subject);
              if (typeof filesystem.sha256File !== "function") {
                throw notImplemented("sha256File");
              }
              return await filesystem.sha256File(path);
            },
          );
        },
        async lockFile(path: string, lock?: number) {
          return await (await fs(this.subject)).lockFile(path, lock);
        },

        async readdir(path: string, options?) {
          const files = await (await fs(this.subject)).readdir(path, options);
          if (!options?.withFileTypes) {
            return files;
          }
          // Dirent - change the [Symbol(type)] field to something serializable so client can use this:
          return files.map((x) => {
            // @ts-ignore
            return { ...x, type: x[Object.getOwnPropertySymbols(x)[0]] };
          });
        },
        async readlink(path: string) {
          return await (await fs(this.subject)).readlink(path);
        },
        async realpath(path: string) {
          return await (await fs(this.subject)).realpath(path);
        },
        async canonicalSyncFsPath(path: string) {
          const filesystem = await fs(this.subject);
          if (typeof filesystem.canonicalSyncFsPath === "function") {
            return await filesystem.canonicalSyncFsPath(path);
          }
          if (typeof filesystem.realpath === "function") {
            try {
              return await filesystem.realpath(path);
            } catch {
              return path;
            }
          }
          return path;
        },
        async canonicalSyncIdentityPath(path: string) {
          const filesystem = await fs(this.subject);
          if (typeof filesystem.canonicalSyncIdentityPath === "function") {
            return await filesystem.canonicalSyncIdentityPath(path);
          }
          if (typeof filesystem.realpath === "function") {
            try {
              return await filesystem.realpath(path);
            } catch {
              return path;
            }
          }
          return path;
        },
        async syncFsWatch(path: string, active: boolean = true, info?: any) {
          return await (await fs(this.subject)).syncFsWatch(path, active, info);
        },
        async syncFsReconcile(path: string, info?: any) {
          const filesystem = await fs(this.subject);
          if (typeof filesystem.syncFsReconcile === "function") {
            return await filesystem.syncFsReconcile(path, info);
          }
        },
        async rename(oldPath: string, newPath: string) {
          await (await fs(this.subject)).rename(oldPath, newPath);
          void reportMutation(this.subject, "rename", newPath);
        },
        async move(
          src: string | string[],
          dest: string,
          options?: { overwrite?: boolean },
        ) {
          const result = await (
            await fs(this.subject)
          ).move(src, dest, options);
          void reportMutation(this.subject, "move", dest);
          return result;
        },
        async ripgrep(path: string, pattern: string, options?: RipgrepOptions) {
          return await (await fs(this.subject)).ripgrep(path, pattern, options);
        },
        async rustic(args: string[]) {
          return await (await fs(this.subject)).rustic(args);
        },
        async rm(path: string | string[], options?) {
          await (await fs(this.subject)).rm(path, options);
          void reportMutation(
            this.subject,
            "rm",
            typeof path === "string" ? path : undefined,
          );
        },
        async rmdir(path: string, options?) {
          await (await fs(this.subject)).rmdir(path, options);
          void reportMutation(this.subject, "rmdir", path);
        },
        async stat(path: string): Promise<IStats> {
          const s = await (await fs(this.subject)).stat(path);
          return {
            ...s,
            // for some reason these times get corrupted on transport from the nodejs datastructure,
            // so we make them standard Date objects.
            atime: new Date(s.atime),
            mtime: new Date(s.mtime),
            ctime: new Date(s.ctime),
            birthtime: new Date(s.birthtime),
          };
        },
        async symlink(target: string, path: string) {
          await (await fs(this.subject)).symlink(target, path);
          void reportMutation(this.subject, "symlink", path);
        },
        async truncate(path: string, len?: number) {
          await (await fs(this.subject)).truncate(path, len);
          void reportMutation(this.subject, "truncate", path);
        },
        async unlink(path: string) {
          await (await fs(this.subject)).unlink(path);
          void reportMutation(this.subject, "unlink", path);
        },
        async utimes(
          path: string,
          atime: number | string | Date,
          mtime: number | string | Date,
        ) {
          await (await fs(this.subject)).utimes(path, atime, mtime);
          void reportMutation(this.subject, "utimes", path);
        },
        async writeFile(
          path: string,
          data: string | Buffer | PatchWriteRequest,
          saveLast?: boolean,
        ) {
          await (await fs(this.subject)).writeFile(path, data, saveLast);
          void reportMutation(this.subject, "writeFile", path);
        },
        async saveSyncedFile(
          path: string,
          data: string | PatchWriteRequest,
          options: SaveSyncedFileOptions,
        ) {
          const filesystem = await fs(this.subject);
          if (typeof filesystem.saveSyncedFile !== "function") {
            throw notImplemented("saveSyncedFile");
          }
          const result = await filesystem.saveSyncedFile(
            path,
            data,
            validSaveSyncedFileOptions(options),
          );
          if (result.status === "saved") {
            void reportMutation(this.subject, "writeFile", path);
          }
          return result;
        },
        async reserveWrite() {
          return receipts.reserve(writeReceiptScope(this));
        },
        async writeReceiptStatus(id: string) {
          return receipts.status(writeReceiptScope(this), id);
        },
        async writeFileWithReceipt(id, path, data, saveLast) {
          const scope = writeReceiptScope(this);
          const fingerprint = sha256js(
            Buffer.from(
              encode({
                encoding: DataEncoding.MsgPack,
                mesg: [path, data, saveLast ?? null],
              }),
            ),
          );
          await receipts.execute(scope, id, fingerprint, async () => {
            await (await fs(this.subject)).writeFile(path, data, saveLast);
            void reportMutation(this.subject, "writeFile", path);
          });
        },
        async jupyterImportIpynb(ipynb: object) {
          return await jupyter.importIpynb({
            subject: this.subject!,
            ipynb,
          });
        },
        async jupyterSaveIpynb(
          path: string,
          ipynb: object,
          condition?: JupyterSaveIpynbCondition,
        ) {
          const result = await jupyter.saveIpynb({
            subject: this.subject!,
            path,
            ipynb,
            fs: await fs(this.subject),
            condition: validSaveCondition(condition),
          });
          void reportMutation(this.subject, "jupyterSaveIpynb", path);
          return result;
        },
        async boardOpen(path: string) {
          if (board == null) {
            throw Object.assign(new Error("boards are not implemented"), {
              code: "ENOSYS",
            });
          }
          return await board.open({
            subject: this.subject!,
            path,
            fs: await fs(this.subject),
          });
        },
        async boardSave(path: string) {
          if (board == null) {
            throw Object.assign(new Error("boards are not implemented"), {
              code: "ENOSYS",
            });
          }
          const result = await board.save({
            subject: this.subject!,
            path,
            fs: await fs(this.subject),
          });
          void reportMutation(this.subject, "boardSave", path);
          return result;
        },
        // @ts-ignore
        async watch() {
          const subject = this.subject!;
          if (watches[subject] != null) {
            return;
          }
          const f = await fs(subject);
          watches[subject] = watchServer({
            client: resolvedClient,
            subject: `watch-${subject}`,
            watch: f.watch,
          });
        },
      },
      admission,
    ),
  );
  logger.debug("fsServer: created subscription to ", subject);

  return {
    invalidateSubject: (subject?: string) => {
      if (!subject) return;
      cache.delete(subject);
      if (watches[subject] != null) {
        watches[subject].close();
        delete watches[subject];
      }
    },
    close: () => {
      for (const subject in watches) {
        watches[subject].close();
        delete watches[subject];
      }
      cache.clear();
      cache.cancelTimer();
      sub.close();
    },
  };
}

export type FilesystemClient = Omit<
  Filesystem,
  | "stat"
  | "lstat"
  | "jupyterImportIpynb"
  | "jupyterSaveIpynb"
  | "readFileRange"
  | "writeFileChunk"
  | "sha256File"
> &
  FileWriteReceipts &
  Required<
    Pick<
      Filesystem,
      | "jupyterImportIpynb"
      | "jupyterSaveIpynb"
      | "readFileRange"
      | "writeFileChunk"
      | "sha256File"
    >
  > & {
    listing: (path: string) => Promise<Listing>;
    stat: (path: string) => Promise<Stats>;
    lstat: (path: string) => Promise<Stats>;
    writeFileIfUnchanged: (
      path: string,
      content: string,
      baseContents: string,
      saveLast?: boolean,
    ) => Promise<void>;
  };

const PATCH_FALLBACK_CODES = new Set([
  "ETAG_MISMATCH",
  "PATCH_FAILED",
  "PATCH_TOO_LARGE",
  "EINVAL",
]);

async function writeFileDeltaImpl(
  writeFile: (
    path: string,
    data: string | Buffer | PatchWriteRequest,
    saveLast?: boolean,
  ) => Promise<void>,
  path: string,
  content: string | Buffer,
  options: WriteFileDeltaOptions = {},
): Promise<void> {
  const {
    baseContents,
    // serialized patch length must be at most
    // if content is <= than minLength, never use patching
    minLength = 1024,
    saveLast,
  } = options;
  if (
    typeof content !== "string" ||
    typeof baseContents !== "string" ||
    content.length <= minLength
  ) {
    await writeFile(path, content, saveLast);
    return;
  }

  if (baseContents === content) {
    return;
  }

  if (!baseContents.length || !content.length) {
    await writeFile(path, content, saveLast);
    return;
  }

  const patch = make_patch(baseContents, content);
  try {
    const sha = await sha256Hex(baseContents);
    await writeFile(
      path,
      {
        patch,
        sha256: sha,
      },
      saveLast,
    );
  } catch (err: any) {
    if (!PATCH_FALLBACK_CODES.has(err?.code)) {
      throw err;
    }
    await writeFile(path, content, saveLast);
  }
}

export async function writeFileIfUnchangedImpl(
  writeFile: (
    path: string,
    data: string | Buffer | PatchWriteRequest,
    saveLast?: boolean,
  ) => Promise<void>,
  path: string,
  content: string,
  baseContents: string,
  saveLast?: boolean,
): Promise<void> {
  if (baseContents === content) return;
  const patch = make_patch(baseContents, content);
  const sha = await sha256Hex(baseContents);
  // Deliberately do not fall back to a full write. A mismatch means another
  // writer changed the file and the caller must surface a conflict.
  await writeFile(path, { patch, sha256: sha }, saveLast);
}

async function sha256Hex(text: string): Promise<string> {
  const webCrypto = (globalThis as any).crypto ?? (globalThis as any).msCrypto;
  const subtle = webCrypto?.subtle ?? webCrypto?.webkitSubtle;
  if (subtle && typeof TextEncoder !== "undefined") {
    const encoder = new TextEncoder();
    const data = encoder.encode(text);
    const buffer = await subtle.digest("SHA-256", data);
    return bufferToHex(new Uint8Array(buffer));
  }
  return sha256js(text);
}

function bufferToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Save text with saveSyncedFile. Of a larger text only the difference to
 * baseContents, the last known content of the file, is sent if that fits.
 */
export async function saveSyncedText(
  fs: Pick<Filesystem, "saveSyncedFile">,
  path: string,
  text: string,
  {
    baseContents,
    minLength = 1024,
    ...options
  }: SaveSyncedFileOptions & { baseContents?: string; minLength?: number },
): Promise<SaveSyncedFileResult> {
  if (fs.saveSyncedFile == null) throw notImplemented("saveSyncedFile");
  if (
    baseContents &&
    text.length > minLength &&
    baseContents !== text // e.g. somebody else has changed the file since
  ) {
    const result = await fs.saveSyncedFile(
      path,
      {
        patch: make_patch(baseContents, text),
        sha256: await sha256Hex(baseContents),
      },
      options,
    );
    if (result.status !== "resend") return result;
  }
  return await fs.saveSyncedFile(path, text, options);
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

export function validSaveSyncedFileOptions(
  options: SaveSyncedFileOptions,
): SaveSyncedFileOptions {
  const { sha256, epoch, seq, proven, heads } = options ?? {};
  if (
    typeof sha256 !== "string" ||
    !SHA256_HEX.test(sha256) ||
    !Number.isSafeInteger(epoch) ||
    !Number.isSafeInteger(seq) ||
    (heads != null &&
      (!Array.isArray(heads) ||
        heads.length > 1000 ||
        heads.some((x) => typeof x !== "string" || x.length > 100)))
  ) {
    throw Object.assign(new Error("invalid options to save a synced file"), {
      code: "EINVAL",
    });
  }
  return { sha256, epoch, seq, proven: proven === true, heads };
}

// Only an absent condition (undefined or null) means an unconditional save.
// Anything else must be exactly { createOnly: true } or { ifDiskSha256:
// [1..4 sha256 hex digests] }; everything else is refused, never ignored (an
// ignored condition would be an unconditional write).
export function validSaveCondition(
  condition: unknown,
): JupyterSaveIpynbCondition | undefined {
  if (condition == null) return;
  const fail = (): never => {
    throw Object.assign(new Error("invalid notebook save condition"), {
      code: "EINVAL",
    });
  };
  if (typeof condition != "object" || Array.isArray(condition)) fail();
  const keys = Object.keys(condition as object);
  if (keys.length != 1) fail();
  const { createOnly, ifDiskSha256 } = condition as any;
  if (keys[0] == "createOnly") {
    if (createOnly !== true) fail();
    return { createOnly: true };
  }
  if (keys[0] == "ifDiskSha256") {
    if (
      !Array.isArray(ifDiskSha256) ||
      ifDiskSha256.length == 0 ||
      ifDiskSha256.length > 4 ||
      !ifDiskSha256.every(
        (x) => typeof x == "string" && /^[0-9a-f]{64}$/.test(x),
      )
    ) {
      fail();
    }
    return { ifDiskSha256: [...ifDiskSha256] };
  }
  return fail();
}

export function getService({
  service = DEFAULT_FILE_SERVICE,
}: {
  service?: string;
} = {}) {
  return service;
}

export function fsSubject({
  project_id,
  service = DEFAULT_FILE_SERVICE,
}: {
  project_id: string;
  service?: string;
}) {
  if (!isValidUUID(project_id)) {
    throw Error(`project_id must be a valid uuid -- ${project_id}`);
  }
  if (typeof service != "string") {
    throw Error("service must be a string");
  }
  return `${getService({ service })}.project-${project_id}`;
}

export function viewerFsSubject({
  project_id,
  account_id,
  service = VIEWER_FILE_SERVICE,
}: {
  project_id: string;
  account_id: string;
  service?: string;
}) {
  if (!isValidUUID(project_id)) {
    throw Error(`project_id must be a valid uuid -- ${project_id}`);
  }
  if (!isValidUUID(account_id)) {
    throw Error(`account_id must be a valid uuid -- ${account_id}`);
  }
  if (typeof service != "string") {
    throw Error("service must be a string");
  }
  return `${getService({ service })}.project-${project_id}.account-${account_id}`;
}

export function parseViewerFsSubject(
  subject: string,
): { project_id: string; account_id: string } | undefined {
  const parts = subject.split(".");
  if (parts.length !== 3 || parts[0] !== VIEWER_FILE_SERVICE) {
    return;
  }
  const project_id = parts[1]?.startsWith("project-")
    ? parts[1].slice("project-".length)
    : "";
  const account_id = parts[2]?.startsWith("account-")
    ? parts[2].slice("account-".length)
    : "";
  if (!isValidUUID(project_id) || !isValidUUID(account_id)) {
    return;
  }
  return { project_id, account_id };
}

export function shareFsSubject({
  project_id,
  share_id,
  account_id,
  service = SHARE_FILE_SERVICE,
}: {
  project_id: string;
  share_id: string;
  account_id: string;
  service?: string;
}) {
  if (!isValidUUID(project_id)) {
    throw Error(`project_id must be a valid uuid -- ${project_id}`);
  }
  if (!isValidUUID(share_id)) {
    throw Error(`share_id must be a valid uuid -- ${share_id}`);
  }
  if (!isValidUUID(account_id)) {
    throw Error(`account_id must be a valid uuid -- ${account_id}`);
  }
  if (typeof service != "string") {
    throw Error("service must be a string");
  }
  return `${getService({ service })}.project-${project_id}.share-${share_id}.account-${account_id}`;
}

export function parseShareFsSubject(
  subject: string,
): { project_id: string; share_id: string; account_id: string } | undefined {
  const parts = subject.split(".");
  if (parts.length !== 4 || parts[0] !== SHARE_FILE_SERVICE) {
    return;
  }
  const project_id = parts[1]?.startsWith("project-")
    ? parts[1].slice("project-".length)
    : "";
  const share_id = parts[2]?.startsWith("share-")
    ? parts[2].slice("share-".length)
    : "";
  const account_id = parts[3]?.startsWith("account-")
    ? parts[3].slice("account-".length)
    : "";
  if (
    !isValidUUID(project_id) ||
    !isValidUUID(share_id) ||
    !isValidUUID(account_id)
  ) {
    return;
  }
  return { project_id, share_id, account_id };
}

const DEFAULT_FS_CALL_TIMEOUT = 5 * 60_000;

function requireClient(client: Client | undefined, context: string): Client {
  if (client == null) {
    throw new Error(
      `${context} must provide an explicit Conat client for routed filesystem access`,
    );
  }
  return client;
}

function isDuplicateWatchServerError(
  err: unknown,
  watchSubject: string,
): boolean {
  const text = `${err ?? ""}`;
  return (
    text.includes(
      "there can be at most one socket server per client listening on a subject",
    ) && text.includes(`subject='${watchSubject}'`)
  );
}

export const FS_ADMISSION_RETRIES = 3;
const FS_ADMISSION_RETRY_MAX_DELAY_MS = 5_000;

// Whether an error is a refusal that asks to be retried later: code 429 with
// retry_after_ms, which the fs service's per-project admission (C2) sends
// before running the method.  Other 429s (no retry_after_ms) are not retried.
export function isRetryLaterRefusal(err: any): boolean {
  return (
    `${err?.code}` === "429" &&
    Number.isSafeInteger(err?.retry_after_ms) &&
    err.retry_after_ms >= 0
  );
}

export async function retryAdmissionRefusal<T>(
  operation: () => Promise<T>,
  {
    retries = FS_ADMISSION_RETRIES,
    sleep = (ms: number) =>
      new Promise<void>((resolve) => setTimeout(resolve, ms)),
  }: { retries?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation();
    } catch (err) {
      if (attempt >= retries || !isRetryLaterRefusal(err)) throw err;
      const base = Math.min(
        FS_ADMISSION_RETRY_MAX_DELAY_MS,
        (err as any).retry_after_ms * (attempt + 1),
      );
      await sleep(base + Math.floor(Math.random() * 250));
    }
  }
}

// The fs call proxy, with every remote method retried on an admission refusal
// (safe for any method: a refused call never ran).  Methods fsClient assigns
// itself are kept as they are: they reach the remote through the retrying ones.
function retryingAdmissionRefusals<T extends object>(call: T): T {
  // Only the remote methods the call proxy synthesizes are wrapped: anything
  // present on it (fsClient's own overrides, assigned below; plain values;
  // inherited Object methods) is returned as is, and assignments land on the
  // proxy as before.
  return new Proxy(call, {
    get(target, name, receiver) {
      const value = Reflect.get(target, name, receiver);
      if (
        typeof value !== "function" ||
        typeof name !== "string" ||
        // present on the proxy's target or its prototype chain (fsClient's
        // overrides, toString, valueOf, constructor, ...): as is
        Reflect.has(target, name)
      ) {
        return value;
      }
      // (async, like the call proxy's own methods: code that inspects them,
      // e.g. jest's matcher detection, must see the same kind of function)
      return async (...args: unknown[]) =>
        await retryAdmissionRefusal(() => value.apply(target, args));
    },
  });
}

export function fsClient({
  client,
  subject,
  timeout = DEFAULT_FS_CALL_TIMEOUT,
  waitForInterest = true,
}: {
  client: Client;
  subject: string;
  timeout?: number;
  waitForInterest?: boolean;
}): FilesystemClient {
  const resolvedClient = requireClient(client, "fsClient");
  let call = retryingAdmissionRefusals(
    resolvedClient.call<FilesystemClient>(subject, {
      timeout,
      waitForInterest,
    }),
  );
  // Reconcile a lost reply before receipt retention expires. A slow write can
  // remain in flight across attempts; the server still executes it only once.
  const receiptCall = retryingAdmissionRefusals(
    resolvedClient.call<FileWriteReceipts>(subject, {
      timeout: Math.min(timeout, 10_000),
      waitForInterest,
    }),
  );
  call.reserveWrite = receiptCall.reserveWrite.bind(receiptCall);
  call.writeReceiptStatus = receiptCall.writeReceiptStatus.bind(receiptCall);
  call.writeFileWithReceipt =
    receiptCall.writeFileWithReceipt.bind(receiptCall);

  const writeFile0 = call.writeFile.bind(call);
  call.writeFile = async (path, data, saveLast) => {
    if (!resolvedClient.info?.user?.auth_api_key)
      return await writeFile0(path, data, saveLast);
    const binding = () => {
      const key = resolvedClient.info?.user?.auth_api_key;
      return (
        key &&
        JSON.stringify([
          key.account_id,
          key.key_id,
          key.scope_revision,
          key.project_id,
          key.placement_revision,
          [...key.capabilities].sort(),
          key.viewer_policy_hash ?? null,
          [...key.subjects].sort(),
        ])
      );
    };
    const original = binding();
    // A failed reservation may leave an unused bounded slot, but never a write.
    // Once reserved, all recovery uses the same ID; unknown is terminal.
    const recover = async <T>(operation: () => Promise<T>): Promise<T> => {
      for (let attempt = 0; ; attempt++) {
        if (binding() !== original)
          throw new ConatError("write authority changed during recovery", {
            code: 403,
          });
        try {
          return await operation();
        } catch (error) {
          if (
            attempt >= 2 ||
            (error?.code !== "CONNECTION_LOST" && error?.code !== 408)
          )
            throw error;
          await delay(250);
          await resolvedClient.waitUntilSignedIn({ timeout: 10_000 });
        }
      }
    };
    const id = await recover(() => call.reserveWrite());
    await recover(() => call.writeFileWithReceipt(id, path, data, saveLast));
  };

  const readdir0 = call.readdir.bind(call);
  call.readdir = async (path: string, options?) => {
    const files = await readdir0(path, options);
    if (options?.withFileTypes) {
      return files.map((x) => new Dirent(x.name, x.parentPath, x.path, x.type));
    } else {
      return files;
    }
  };

  let constants: any = null;
  const stat0 = call.stat.bind(call);
  call.stat = async (path: string) => {
    const s = await stat0(path);
    constants = constants ?? (await call.constants());
    const stats = new Stats(constants);
    for (const k in s) {
      stats[k] = s[k];
    }
    return stats;
  };

  const lstat0 = call.lstat.bind(call);
  call.lstat = async (path: string) => {
    const s = await lstat0(path);
    constants = constants ?? (await call.constants());
    const stats = new Stats(constants);
    for (const k in s) {
      stats[k] = s[k];
    }
    return stats;
  };

  const ensureWatchServerExists = call.watch.bind(call);
  call.watch = async (path: string, options?) => {
    if (!(await call.exists(path))) {
      const err = new Error(
        `ENOENT: no such file or directory, watch '${path}'`,
      );
      // @ts-ignore
      err.code = "ENOENT";
      throw err;
    }
    const watchSubject = `watch-${subject}`;
    try {
      await ensureWatchServerExists(path, options);
    } catch (err) {
      if (!isDuplicateWatchServerError(err, watchSubject)) {
        throw err;
      }
    }
    return await watchClient({
      client: resolvedClient,
      subject: watchSubject,
      path,
      options,
      fs: call,
    });
  };
  call.listing = async (path: string) => {
    return await listing({ fs: call, path });
  };

  call.writeFileDelta = async (
    path: string,
    content: string | Buffer,
    options?: WriteFileDeltaOptions,
  ) => {
    await writeFileDeltaImpl(call.writeFile, path, content, options);
  };
  call.writeFileIfUnchanged = async (
    path: string,
    content: string,
    baseContents: string,
    saveLast?: boolean,
  ) => {
    await writeFileIfUnchangedImpl(
      call.writeFile,
      path,
      content,
      baseContents,
      saveLast,
    );
  };

  return call;
}
