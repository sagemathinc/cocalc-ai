/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import type { Filesystem as ConatFilesystem } from "@cocalc/conat/files/fs";
import {
  validateFileRange,
  type FileRangeOptions,
  type FileRangeResult,
} from "@cocalc/conat/files/chunked-transfer";
import {
  normalizeProjectViewerPolicyPath,
  viewerReadPolicyAllowsPath,
  viewerReadPolicyMayAllowDescendant,
  type ProjectViewerReadPolicy,
} from "@cocalc/util/project-access";
import { projectRuntimeHomeRelativePath } from "@cocalc/util/project-runtime";
import { trimTrailingSlashes } from "@cocalc/util/linear-text";

// Largest file a viewer (e.g. someone opening a published share) can read.
// Viewers are always authenticated, so this only bounds the file bytes one
// read returns (the read, serialization and transport each hold copies); it is
// high enough for large published notebooks.
export const VIEWER_READ_MAX_BYTES = 20 * 1024 * 1024;

// Largest file (total size) a read-only grant may read through chunked ranged
// reads (readFileRange, used by `cocalc project file get`); undefined means
// no per-file limit.  Each chunk is still separately bounded, the read policy
// is checked on every chunk, and chunk operations are admission-limited, so a
// large download is many small bounded reads.  Read-only grants may download
// files of any size (owner decision, Dec 16 2026); set a number here to cap it.
export const VIEWER_READ_MAX_FILE_BYTES: number | undefined = undefined;

function viewerAccessDenied(path: string): NodeJS.ErrnoException {
  const err = new Error(
    `EACCES: permission denied by viewer read policy, open '${path}'`,
  ) as NodeJS.ErrnoException;
  err.code = "EACCES";
  err.errno = -13;
  err.path = path;
  err.syscall = "open";
  return err;
}

export function assertViewerCanonicalPathAllowed({
  canonicalIdentity,
  readPolicy,
  path,
}: {
  canonicalIdentity: string;
  readPolicy: ProjectViewerReadPolicy;
  path: string;
}): string {
  const relativeHomePath = projectRuntimeHomeRelativePath(canonicalIdentity);
  const canonical =
    canonicalIdentity.startsWith("/") && relativeHomePath == null
      ? undefined
      : normalizeProjectViewerPolicyPath(relativeHomePath ?? canonicalIdentity);
  if (
    canonical == null ||
    !viewerReadPolicyAllowsPath({ policy: readPolicy, path: canonical })
  ) {
    throw viewerAccessDenied(path);
  }
  return canonical;
}

async function assertViewerPathAllowed({
  fs,
  readPolicy,
  path,
}: {
  fs: ConatFilesystem;
  readPolicy: ProjectViewerReadPolicy;
  path: string;
}): Promise<string> {
  if (typeof fs.canonicalSyncIdentityPath !== "function") {
    throw new Error("project filesystem does not support canonical paths");
  }
  const canonicalIdentity = await fs.canonicalSyncIdentityPath(path);
  return assertViewerCanonicalPathAllowed({
    canonicalIdentity,
    readPolicy,
    path,
  });
}

async function canonicalProjectRelativePath({
  fs,
  path,
}: {
  fs: ConatFilesystem;
  path: string;
}): Promise<string | undefined> {
  if (typeof fs.canonicalSyncIdentityPath !== "function") {
    throw new Error("project filesystem does not support canonical paths");
  }
  const canonicalIdentity = await fs.canonicalSyncIdentityPath(path);
  const relativeHomePath = projectRuntimeHomeRelativePath(canonicalIdentity);
  return canonicalIdentity.startsWith("/") && relativeHomePath == null
    ? undefined
    : normalizeProjectViewerPolicyPath(relativeHomePath ?? canonicalIdentity);
}

function joinViewerPath(parent: string, name: string): string {
  if (!parent || parent === ".") {
    return name;
  }
  return `${trimTrailingSlashes(parent)}/${name}`;
}

function joinCanonicalPath(parent: string, name: string): string {
  return parent ? `${parent}/${name}` : name;
}

function isDirectoryListingEntry(info: any): boolean {
  return info?.isDir === true || info?.type === "d";
}

async function viewerChildVisibleInListing({
  fs,
  readPolicy,
  parentPath,
  parentCanonical,
  name,
  info,
}: {
  fs: ConatFilesystem;
  readPolicy: ProjectViewerReadPolicy;
  parentPath: string;
  parentCanonical: string;
  name: string;
  info: any;
}): Promise<boolean> {
  const childPath = joinViewerPath(parentPath, name);
  try {
    await assertViewerPathAllowed({ fs, readPolicy, path: childPath });
    return true;
  } catch {}
  if (!isDirectoryListingEntry(info)) {
    return false;
  }
  return viewerReadPolicyMayAllowDescendant({
    policy: readPolicy,
    path: joinCanonicalPath(parentCanonical, name),
  });
}

export function createViewerReadOnlyFilesystem({
  fs,
  readPolicy,
}: {
  fs: ConatFilesystem;
  readPolicy: ProjectViewerReadPolicy;
}): ConatFilesystem {
  return {
    constants: async () => await fs.constants(),
    describeFile: async (path: string) => {
      await assertViewerPathAllowed({ fs, readPolicy, path });
      return await fs.describeFile(path);
    },
    exists: async (path: string) => {
      try {
        await assertViewerPathAllowed({ fs, readPolicy, path });
      } catch {
        return false;
      }
      return await fs.exists(path);
    },
    getListing: async (path: string) => {
      const canonical = await canonicalProjectRelativePath({ fs, path });
      if (canonical == null) {
        throw viewerAccessDenied(path);
      }
      if (
        !viewerReadPolicyAllowsPath({ policy: readPolicy, path: canonical }) &&
        !viewerReadPolicyMayAllowDescendant({
          policy: readPolicy,
          path: canonical,
        })
      ) {
        throw viewerAccessDenied(path);
      }
      const listing = await fs.getListing(path);
      const files = listing?.files ?? {};
      const filtered: typeof files = {};
      for (const [name, info] of Object.entries(files)) {
        if (
          await viewerChildVisibleInListing({
            fs,
            readPolicy,
            parentPath: path,
            parentCanonical: canonical,
            name,
            info,
          })
        ) {
          filtered[name] = info;
        }
      }
      return { ...listing, files: filtered };
    },
    lstat: async (path: string) => {
      await assertViewerPathAllowed({ fs, readPolicy, path });
      return await fs.lstat(path);
    },
    readFile: async (path: string, encoding?: string, lock?: number) => {
      const readAuthorized = (
        fs as ConatFilesystem & {
          readRegularFileAuthorized?: (opts: {
            path: string;
            authorizeCanonicalIdentity: (identity: string) => void;
            maxBytes: number;
            encoding?: string;
            lock?: number;
          }) => Promise<string | Buffer>;
        }
      ).readRegularFileAuthorized;
      if (!readAuthorized) {
        throw new Error("viewer filesystem requires descriptor-anchored reads");
      }
      return await readAuthorized({
        path,
        authorizeCanonicalIdentity: (canonicalIdentity) =>
          assertViewerCanonicalPathAllowed({
            canonicalIdentity,
            readPolicy,
            path,
          }),
        maxBytes: VIEWER_READ_MAX_BYTES,
        encoding,
        lock,
      });
    },
    // Every chunk is a fresh, separately authorized read: the opened file's
    // canonical identity is checked against the read policy (and the per-file
    // cap, if one is set) before any byte of that chunk is read.
    readFileRange: async (
      path: string,
      options: FileRangeOptions,
    ): Promise<FileRangeResult> => {
      const range = validateFileRange(options);
      const readRangeAuthorized = (
        fs as ConatFilesystem & {
          readFileRangeAuthorized?: (
            opts: FileRangeOptions & {
              path: string;
              authorizeCanonicalIdentity: (identity: string) => void;
              maxFileBytes?: number;
            },
          ) => Promise<FileRangeResult>;
        }
      ).readFileRangeAuthorized;
      if (!readRangeAuthorized) {
        throw new Error("viewer filesystem requires descriptor-anchored reads");
      }
      return await readRangeAuthorized({
        ...range,
        path,
        authorizeCanonicalIdentity: (canonicalIdentity) =>
          assertViewerCanonicalPathAllowed({
            canonicalIdentity,
            readPolicy,
            path,
          }),
        ...(VIEWER_READ_MAX_FILE_BYTES == null
          ? {}
          : { maxFileBytes: VIEWER_READ_MAX_FILE_BYTES }),
      });
    },
    readdir: async (path: string, options?: any) => {
      if (options?.recursive) {
        throw new Error("recursive viewer directory listing is not supported");
      }
      await assertViewerPathAllowed({ fs, readPolicy, path });
      const entries = await fs.readdir(path, options);
      if (!options?.withFileTypes) {
        const names = entries as string[];
        const allowed: string[] = [];
        for (const name of names) {
          const childPath = path ? `${path}/${name}` : name;
          try {
            await assertViewerPathAllowed({
              fs,
              readPolicy,
              path: childPath,
            });
            allowed.push(name);
          } catch {}
        }
        return allowed;
      }
      const allowed: any[] = [];
      for (const entry of entries as any[]) {
        const childPath = path ? `${path}/${entry.name}` : entry.name;
        try {
          await assertViewerPathAllowed({ fs, readPolicy, path: childPath });
          allowed.push(entry);
        } catch {}
      }
      return allowed as any;
    },
    readlink: async (path: string) => {
      await assertViewerPathAllowed({ fs, readPolicy, path });
      return await fs.readlink(path);
    },
    realpath: async (path: string) => {
      return await assertViewerPathAllowed({ fs, readPolicy, path });
    },
    canonicalSyncIdentityPath: async (path: string) => {
      return await assertViewerPathAllowed({ fs, readPolicy, path });
    },
    stat: async (path: string) => {
      await assertViewerPathAllowed({ fs, readPolicy, path });
      return await fs.stat(path);
    },
  } as ConatFilesystem;
}
