/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/*
The Sagebrush file facade (plan v3.24, contract v1.5.1): the conat service
`files.project-<id>`, which Sagebrush tabs reach with a page token for that one
subject.  The browser side is @cocalc/conat/files/sagebrush-client.

Nine calls over plain files, no watching: list, versions, read, and the writes
writeIfUnchanged, create, rename, trash, mkdir, unlink.  This is the read-only
phase (M1): every write is refused with READ_ONLY.

Rules every call follows:
- Paths are relative to the project's home: no leading "/", no "." or ".."
  segment, no empty segment, no NUL.  A segment starting with "." is refused
  unless the path is inside .local/share/sagebrush/ (Sagebrush's own data).
  Listings of other folders leave out dot entries.  A path breaking these rules
  is refused with EACCES (path rules only).
- Nothing follows a symlink, as the file or as any folder on its path: list
  reports one (isSymlink), list and read through one are refused with SYMLINK,
  versions reports such a path as missing.  So the path rules apply to where
  a path really leads.
- version = "<size>:<mtime_ns>:<ino>", opaque to the client except equality.
- A project not resident on this host (archived, moved away, or being
  deleted) is refused with PROJECT_NOT_RESIDENT, and its home is never
  created.
*/

import { createHash } from "node:crypto";
import type { PathIdentity } from "@cocalc/backend/sandbox";
import { ConatError } from "@cocalc/conat/core/client";
import type { Client } from "@cocalc/conat/core/client";
import { isValidUUID } from "@cocalc/util/misc";
import {
  MAX_FILE_BYTES,
  SAGEBRUSH_FILES_PROTOCOL,
} from "@cocalc/conat/files/sagebrush-client";
import { getLogger } from "@cocalc/backend/logger";

const logger = getLogger("project-host:sagebrush-files");

export const SAGEBRUSH_FILES_SUBJECT_PATTERN = "files.*";
export const VERSIONS_MAX_PATHS = 64;
// a listing must fit in one conat message (8 MB): a folder with more entries
// is refused with TOO_LARGE rather than sent in part
export const LIST_MAX_ENTRIES = 10_000;
// one fast-rpc message carries at most conat's MAX_PAYLOAD (8 MB)
export const FACADE_MAX_FILE_BYTES = MAX_FILE_BYTES;

const SAGEBRUSH_DATA = [".local", "share", "sagebrush"];

const WRITE_METHODS = new Set([
  "writeIfUnchanged",
  "create",
  "rename",
  "trash",
  "mkdir",
  "unlink",
]);

// What the facade needs of a project's files; the host passes the sandbox.
export interface FacadeFilesystem {
  statNoFollow(path: string): Promise<PathIdentity>;
  readFileNoFollow(
    path: string,
    opts: { maxBytes: number },
  ): Promise<{ bytes: Buffer; identity: PathIdentity }>;
  readdir(
    path: string,
    opts: { withFileTypes: true },
  ): Promise<
    { name: string; isSymbolicLink(): boolean; isDirectory(): boolean }[]
  >;
}

export interface SagebrushFilesDeps {
  // the project's files, or a PROJECT_NOT_RESIDENT refusal; never creates a
  // home
  filesystemOf(project_id: string): Promise<FacadeFilesystem>;
  // for tests (default LIST_MAX_ENTRIES)
  maxListEntries?: number;
}

function refuse(code: string, message: string): never {
  throw new ConatError(message, { code });
}

export function projectIdOfFacadeSubject(subject: string): string {
  const parts = `${subject}`.split(".");
  const project_id =
    parts.length === 2 &&
    parts[0] === "files" &&
    parts[1].startsWith("project-")
      ? parts[1].slice("project-".length)
      : "";
  if (!isValidUUID(project_id)) {
    refuse("EACCES", `not a project files subject: ${subject}`);
  }
  return project_id;
}

function inSagebrushData(segments: string[]): boolean {
  return (
    segments.length >= SAGEBRUSH_DATA.length &&
    SAGEBRUSH_DATA.every((s, i) => segments[i] === s)
  );
}

// The checked path ("" is the home, allowed only where `root` is true).
export function checkFacadePath(
  path: unknown,
  { root = false }: { root?: boolean } = {},
): string {
  if (typeof path !== "string") refuse("EACCES", "a path must be a string");
  if (path === "") {
    if (root) return "";
    refuse("EACCES", "a path is required");
  }
  if (path.includes("\0")) refuse("EACCES", "a path can't contain NUL");
  const segments = path.split("/");
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") {
      refuse("EACCES", `not a plain relative path: ${JSON.stringify(path)}`);
    }
  }
  if (segments.some((s) => s.startsWith(".")) && !inSagebrushData(segments)) {
    refuse(
      "EACCES",
      `dot paths are only allowed under .local/share/sagebrush/`,
    );
  }
  return path;
}

export function versionOf(identity: PathIdentity): string {
  const size = identity.isDirectory ? 0 : identity.size;
  return `${size}:${identity.mtime_ns}:${identity.ino}`;
}

// A filesystem error as a contract code (the client maps anything else to an
// unknown outcome).
function mapFsError(err: any): never {
  if (isSandboxEscape(err)) {
    // a symlink (final or in a folder) leading out of the home
    refuse("EACCES", `${err?.message ?? err}`);
  }
  switch (err?.code) {
    case "ENOENT":
    case "ENOTDIR":
      refuse("ENOENT", `${err?.message ?? err}`);
    case "ELOOP":
      refuse("SYMLINK", `${err?.message ?? err}`);
    case "EACCES":
    case "EPERM":
    case "EISDIR":
      refuse("EACCES", `${err?.message ?? err}`);
    case "EFBIG":
      refuse("TOO_LARGE", `${err?.message ?? err}`);
  }
  throw err;
}

// the sandbox's refusal of a path whose real path leaves the home (it has no
// code of its own)
function isSandboxEscape(err: any): boolean {
  return (
    err?.code == null && /outside of (the )?sandbox/.test(`${err?.message}`)
  );
}

async function guarded<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof ConatError) throw err;
    mapFsError(err);
  }
}

// Refuses (ELOOP, as a symlink) a path any of whose folders is a symlink, so
// the path rules hold for where a path really leads: a symlinked folder could
// otherwise reach dot data (notes -> .ssh) or a file elsewhere in the home.
// Each folder is opened like the target, beneath the home without following
// it.  (A symlink swapped in between this check and the open can still lead
// elsewhere inside the home, never outside it; the page acts for a
// collaborator, who can read those files in CoCalc anyway.)
async function assertNoSymlinkedFolders(
  fs: FacadeFilesystem,
  path: string,
  { includeSelf = false }: { includeSelf?: boolean } = {},
): Promise<void> {
  const segments = path ? path.split("/") : [];
  const last = includeSelf ? segments.length : segments.length - 1;
  for (let i = 1; i <= last; i++) {
    await fs.statNoFollow(segments.slice(0, i).join("/"));
  }
}

type FacadeMethod = (fs: FacadeFilesystem, args: unknown[]) => Promise<unknown>;

export function createSagebrushFilesHandler(deps: SagebrushFilesDeps) {
  // a Map, not an object: a method name from the page must never reach
  // Object.prototype ("constructor", "__proto__", "toString", ...)
  const methods = new Map<string, FacadeMethod>(
    Object.entries({
      list: async (fs, [dir]) => {
        const path = checkFacadePath(dir, { root: true });
        const segments = path ? path.split("/") : [];
        const showDot = inSagebrushData(segments);
        const dirents = await guarded(async () => {
          await assertNoSymlinkedFolders(fs, path, { includeSelf: true });
          return await fs.readdir(path || ".", { withFileTypes: true });
        });
        const maxEntries = deps.maxListEntries ?? LIST_MAX_ENTRIES;
        if (dirents.length > maxEntries) {
          refuse(
            "TOO_LARGE",
            `this folder has more than ${maxEntries} entries; open a subfolder`,
          );
        }
        const entries: unknown[] = [];
        for (const dirent of dirents) {
          if (!showDot && dirent.name.startsWith(".")) continue;
          const child = path ? `${path}/${dirent.name}` : dirent.name;
          if (dirent.isSymbolicLink()) {
            entries.push({
              name: dirent.name,
              isDir: false,
              isSymlink: true,
              size: 0,
              version: "symlink",
            });
            continue;
          }
          let identity: PathIdentity;
          try {
            identity = await fs.statNoFollow(child);
          } catch {
            // gone or changed into something else since readdir: skip it
            continue;
          }
          entries.push({
            name: dirent.name,
            isDir: identity.isDirectory,
            isSymlink: false,
            size: identity.isDirectory ? 0 : identity.size,
            version: versionOf(identity),
          });
        }
        return { entries };
      },

      versions: async (fs, [paths]) => {
        if (!Array.isArray(paths) || paths.length > VERSIONS_MAX_PATHS) {
          refuse(
            "EACCES",
            `versions takes a list of at most ${VERSIONS_MAX_PATHS} paths`,
          );
        }
        const checked = paths.map((path) => checkFacadePath(path));
        return await Promise.all(
          checked.map(async (path) => {
            try {
              await assertNoSymlinkedFolders(fs, path);
              const identity = await fs.statNoFollow(path);
              if (!identity.isFile) return { path, missing: true };
              return {
                path,
                size: identity.size,
                mtime_ns: identity.mtime_ns,
                ino: identity.ino,
                version: versionOf(identity),
              };
            } catch (err: any) {
              if (
                ["ENOENT", "ENOTDIR", "ELOOP"].includes(err?.code) ||
                isSandboxEscape(err)
              ) {
                return { path, missing: true };
              }
              mapFsError(err);
            }
          }),
        );
      },

      read: async (fs, [path]) => {
        const checked = checkFacadePath(path);
        const { bytes, identity } = await guarded(async () => {
          await assertNoSymlinkedFolders(fs, checked);
          return await fs.readFileNoFollow(checked, {
            maxBytes: FACADE_MAX_FILE_BYTES,
          });
        });
        return {
          bytes,
          version: versionOf(identity),
          sha256: createHash("sha256").update(bytes).digest("hex"),
        };
      },
    } satisfies Record<string, FacadeMethod>),
  );

  return async (
    payload: any,
    context?: { subject?: string },
  ): Promise<{ r: unknown }> => {
    const subject = context?.subject ?? "";
    if (payload?.p !== SAGEBRUSH_FILES_PROTOCOL) {
      refuse(
        "PROTOCOL_MISMATCH",
        `this host speaks ${SAGEBRUSH_FILES_PROTOCOL}, not ${payload?.p}`,
      );
    }
    const method = `${payload?.m}`;
    const args = Array.isArray(payload?.a) ? payload.a : [];
    const project_id = projectIdOfFacadeSubject(subject);
    if (WRITE_METHODS.has(method)) {
      refuse("READ_ONLY", "writes through Sagebrush are not enabled yet");
    }
    const impl = methods.get(method);
    if (impl == null) refuse("EACCES", `unknown method ${method}`);
    const fs = await deps.filesystemOf(project_id);
    return { r: await impl(fs, args) };
  };
}

export async function initSagebrushFilesService({
  client,
  deps,
}: {
  client: Client;
  deps: SagebrushFilesDeps;
}) {
  const handler = createSagebrushFilesHandler(deps);
  const service = await client.fastRpcService(
    SAGEBRUSH_FILES_SUBJECT_PATTERN,
    handler,
  );
  logger.info("serving the Sagebrush file facade", {
    pattern: SAGEBRUSH_FILES_SUBJECT_PATTERN,
  });
  return service;
}
