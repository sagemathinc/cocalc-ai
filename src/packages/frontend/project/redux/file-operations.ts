/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { join } from "path";

import { alert_message } from "@cocalc/frontend/alerts";
import { redux } from "@cocalc/frontend/app-framework";
import { webapp_client } from "@cocalc/frontend/webapp-client";
import type { CopyOptions, FilesystemClient } from "@cocalc/conat/files/fs";
import { migrateStarsOnMove } from "@cocalc/frontend/project/page/flyouts/store";
import { confirmReplaceFiles } from "@cocalc/frontend/project/confirm-replace-files";
import { normalizeCpSourcePath } from "@cocalc/frontend/project/copy-paths";
import { notifyProjectFilesystemChange } from "@cocalc/frontend/project/user-filesystem-change";
import { getProjectHomeDirectory } from "@cocalc/frontend/project/home-directory";
import {
  moveDestinationPath,
  normalizeDirectoryDestination,
} from "@cocalc/frontend/project/action-paths";
import { getSnapshotPathTarget } from "@cocalc/util/consts/snapshots";
import * as misc from "@cocalc/util/misc";

type SetActivity = (opts: any) => Promise<void> | void;
type LogProjectEvent = (event: any) => string | undefined;
const SNAPSHOT_PRUNE_TIMEOUT_MS = 10 * 60 * 1000;
const SNAPSHOT_DELETE_TIMEOUT_MS = 60 * 1000;

type FileOperationContext = {
  projectId: string;
  fs: () => FilesystemClient;
  setActivity: SetActivity;
  log: LogProjectEvent;
};

function isFreshAuthRequiredError(err: unknown): boolean {
  const code = `${(err as any)?.code ?? ""}`.trim().toLowerCase();
  const message = `${(err as any)?.message ?? err ?? ""}`.toLowerCase();
  return code === "fresh_auth_required" || message.includes("fresh auth");
}

export async function copyPaths({
  src,
  dest,
  id,
  only_contents,
  options,
  fs,
  setActivity,
  log,
  appendSlashToDirectoryPaths,
}: {
  src: string[] | string;
  dest: string;
  id?: string;
  only_contents?: boolean;
  options?: CopyOptions;
  fs: () => FilesystemClient;
  setActivity: SetActivity;
  log: LogProjectEvent;
  appendSlashToDirectoryPaths: (paths: string[]) => Promise<string[]>;
}): Promise<void> {
  const srcPaths = typeof src === "string" ? [src] : src;
  const withSlashes = await appendSlashToDirectoryPaths(srcPaths);

  log({
    event: "file_action",
    action: "copied",
    files: withSlashes,
    count: srcPaths.length,
    dest:
      typeof src === "string" || only_contents
        ? dest
        : normalizeDirectoryDestination(dest),
  });

  if (only_contents) {
    src = withSlashes;
  }

  const normalizedSrc =
    typeof src === "string"
      ? normalizeCpSourcePath(src)
      : src.map(normalizeCpSourcePath);
  const count = typeof src === "string" ? 1 : src.length;

  id ??= misc.uuid();
  setActivity({
    id,
    status: `Copying ${count} ${misc.plural(count, "file")} to ${dest}`,
  });

  try {
    await fs().cp(normalizedSrc, dest, {
      recursive: true,
      reflink: true,
      ...options,
    });
    setActivity({ id, stop: "" });
  } catch (err) {
    setActivity({ id, error: `${err}` });
    setActivity({ id, stop: "" });
  }
}

// Copies to a project on another host restore from a backup of the source,
// which leaves out files over its backup file size limit.
async function checkCopyOversizedFiles({
  src_project_id,
  dest_project_id,
  files,
  src_home,
}: {
  src_project_id: string;
  dest_project_id: string;
  files: string[];
  src_home?: string;
}): Promise<{ proceed: boolean; allow_oversized_skip: boolean }> {
  const projectMap = redux.getStore("projects")?.get("project_map");
  const srcHost = projectMap?.getIn([src_project_id, "host_id"]);
  const destHost = projectMap?.getIn([dest_project_id, "host_id"]);
  if (srcHost && srcHost === destHost) {
    return { proceed: true, allow_oversized_skip: false };
  }
  const home = src_home?.replace(/\/+$/, "");
  const paths = files.flatMap((path) => {
    if (!path.startsWith("/")) return [path];
    if (home && (path === home || path.startsWith(`${home}/`))) {
      return [path.slice(home.length + 1)];
    }
    // Paths outside the home directory are not backed up at all.
    return [];
  });
  if (paths.length === 0) {
    return { proceed: true, allow_oversized_skip: false };
  }
  const { checkOversizedFiles } =
    await import("@cocalc/frontend/project/backups/oversized-files");
  return await checkOversizedFiles({
    project_id: src_project_id,
    paths,
    title: "Copy without these files?",
    okText: "Copy without these files",
    consequence:
      "The destination project is on another host, so the copy is made from a backup, which cannot include these files.",
  });
}

export async function copyPathBetweenProjects({
  opts,
  projectId,
  copyOpsTrack,
  appendSlashToDirectoryPaths,
  setActivity,
  log,
}: {
  opts: {
    src: { project_id: string; path: string | string[] };
    src_home?: string;
    dest: { project_id: string; path: string };
    options?: CopyOptions;
  };
  projectId: string;
  copyOpsTrack: (op: any) => void;
  appendSlashToDirectoryPaths: (paths: string[]) => Promise<string[]>;
  setActivity: SetActivity;
  log: LogProjectEvent;
}): Promise<void> {
  const id = misc.uuid();
  const files =
    typeof opts.src.path == "string" ? [opts.src.path] : opts.src.path;
  const src_home =
    opts.src_home ??
    (opts.src.project_id === projectId
      ? getProjectHomeDirectory(projectId)
      : undefined);
  const oversized = await checkCopyOversizedFiles({
    src_project_id: opts.src.project_id,
    dest_project_id: opts.dest.project_id,
    files,
    src_home,
  });
  if (!oversized.proceed) {
    return;
  }
  setActivity({
    id,
    status: `Copying ${files.length} ${misc.plural(
      files.length,
      "path",
    )} to a project`,
  });
  let error: any = undefined;
  try {
    const resp = await webapp_client.project_client.copyPathBetweenProjects({
      ...opts,
      ...(src_home ? { src_home } : {}),
      ...(oversized.allow_oversized_skip ? { allow_oversized_skip: true } : {}),
    });
    copyOpsTrack(resp);
    setActivity({
      id,
      status: `Copy queued (${resp.op_id.slice(0, 8)})`,
    });
    const summary = await webapp_client.conat_client.lroWait({
      op_id: resp.op_id,
      scope_type: resp.scope_type,
      scope_id: resp.scope_id,
      onProgress: (event) => {
        const phase =
          typeof event.phase == "string" && event.phase.length > 0
            ? event.phase
            : typeof event.message == "string" && event.message.length > 0
              ? event.message
              : "running";
        const pct =
          typeof event.progress == "number" && Number.isFinite(event.progress)
            ? ` (${Math.max(0, Math.min(100, Math.round(event.progress)))}%)`
            : "";
        setActivity({
          id,
          status: `Copy ${phase}${pct}`,
        });
      },
    });
    if (summary.status === "succeeded") {
      notifyProjectFilesystemChange(opts.src.project_id);
      notifyProjectFilesystemChange(opts.dest.project_id);
      const withSlashes = await appendSlashToDirectoryPaths(files);
      log({
        event: "file_action",
        action: "copied",
        dest: opts.dest.path,
        files: withSlashes,
        count: files.length,
        project: opts.dest.project_id,
      });
    } else if (summary.status === "canceled") {
      error = summary.error ?? "Copy canceled";
      alert_message({
        type: "warning",
        title: "Copy canceled",
        message: error,
      });
    } else {
      error = summary.error ?? `Copy failed (${summary.status})`;
      alert_message({
        type: "error",
        title: "Copy failed",
        message: error,
      });
    }
  } catch (err) {
    error = `${err}`;
    alert_message({
      type: "error",
      title: "Copy failed",
      message: error,
    });
  } finally {
    setActivity({ id, stop: "", error });
  }
}

function isAlreadyExistsError(err: unknown): boolean {
  const message = `${(err as any)?.message ?? err ?? ""}`;
  return (
    (err as any)?.code === "EEXIST" ||
    message.includes("EEXIST") ||
    // fs-extra's move, used by CoCalc Lite, sets no code
    message.includes("dest already exists")
  );
}

// Move without replacing anything, then ask once about the files that are
// already there. Returns the sources that were moved, and the first error.
async function moveAskingToReplace(
  filesystem: FilesystemClient,
  moves: { src: string; dest: string }[],
): Promise<{ moved: string[]; error?: unknown }> {
  const moved: string[] = [];
  const conflicts: { src: string; dest: string }[] = [];
  let error: unknown = undefined;
  const run = async (
    todo: { src: string; dest: string }[],
    overwrite: boolean,
  ) => {
    await Promise.all(
      todo.map(async (item) => {
        try {
          await filesystem.move(item.src, item.dest, { overwrite });
          moved.push(item.src);
        } catch (err) {
          if (overwrite || !isAlreadyExistsError(err)) {
            error ??= err;
            return;
          }
          let isDirectory: boolean;
          try {
            isDirectory = (await filesystem.stat(item.dest)).isDirectory();
          } catch {
            error ??= err;
            return;
          }
          if (isDirectory) {
            // never replace a whole folder
            error ??= new Error(`a folder already exists at ${item.dest}`);
          } else {
            conflicts.push(item);
          }
        }
      }),
    );
  };
  await run(moves, false);
  if (
    conflicts.length > 0 &&
    (await confirmReplaceFiles(conflicts.map(({ dest }) => dest)))
  ) {
    await run(conflicts, true);
  }
  return { moved, error };
}

export async function renameFile({
  src,
  dest,
  fs,
  isDir,
  setActivity,
  log,
}: {
  src: string;
  dest: string;
  fs: () => FilesystemClient;
  isDir: (path: string) => Promise<boolean>;
  setActivity: SetActivity;
  log: LogProjectEvent;
}): Promise<void> {
  let error: any = undefined;
  const id = misc.uuid();
  const status = `Renaming ${src} to ${dest}`;
  setActivity({ id, status });
  try {
    const result = await moveAskingToReplace(fs(), [{ src, dest }]);
    error = result.error;
    if (result.moved.length > 0) {
      log({
        event: "file_action",
        action: "renamed",
        src,
        dest: dest + ((await isDir(dest)) ? "/" : ""),
      });
    }
  } catch (err) {
    error = err;
  } finally {
    setActivity({ id, stop: "", error });
  }
}

export async function moveFiles({
  src,
  dest,
  projectId,
  fs,
  setActivity,
  log,
}: {
  src: string[];
  dest: string;
} & FileOperationContext): Promise<void> {
  const id = misc.uuid();
  const status = `Moving ${src.length} ${misc.plural(
    src.length,
    "file",
  )} to ${dest}`;
  setActivity({ id, status });
  let error: any = undefined;
  try {
    const result = await moveAskingToReplace(
      fs(),
      src.map((path) => ({ src: path, dest: moveDestinationPath(dest, path) })),
    );
    error = result.error;
    if (result.moved.length > 0) {
      await migrateStarsOnMove(projectId, result.moved, dest);
      log({
        event: "file_action",
        action: "moved",
        files: result.moved,
        dest: normalizeDirectoryDestination(dest),
      });
    }
  } catch (err) {
    error = err;
  } finally {
    setActivity({ id, stop: "", error });
  }
}

export async function deleteFiles({
  paths,
  sudo = false,
  deleteFromSnapshots = false,
  projectId,
  fs,
  setActivity,
  log,
}: {
  paths: string[];
  sudo?: boolean;
  deleteFromSnapshots?: boolean;
} & FileOperationContext): Promise<void> {
  if (paths.length == 0) {
    return;
  }
  const id = misc.uuid();
  const mesg = paths.length === 1 ? `${paths[0]}` : `${paths.length} files`;
  setActivity({ id, status: `Deleting ${mesg}...` });

  try {
    const snapshots: string[] = [];
    const snapshotPrunePaths = new Set<string>();
    const nonSnapshotPaths: string[] = [];
    for (const path of paths) {
      const target = getSnapshotPathTarget(path);
      if (target?.kind === "snapshot") {
        snapshots.push(target.name);
        continue;
      }
      if (target?.kind === "snapshots-root") {
        throw new Error(
          "Delete snapshots individually, not the .snapshots directory.",
        );
      }
      if (target?.kind === "snapshot-entry") {
        if (deleteFromSnapshots) {
          snapshotPrunePaths.add(target.relativePath);
          continue;
        }
        throw new Error(
          `Snapshots are read-only. Delete the snapshot '${target.name}' instead of files inside it.`,
        );
      }
      nonSnapshotPaths.push(path);
      if (deleteFromSnapshots) {
        snapshotPrunePaths.add(path);
      }
    }
    if (snapshotPrunePaths.size > 0) {
      for (const path of snapshotPrunePaths) {
        await webapp_client.conat_client.hub.projects.pruneSnapshotPath({
          browser_id: webapp_client.browser_id,
          project_id: projectId,
          path,
          timeout: SNAPSHOT_PRUNE_TIMEOUT_MS,
        });
      }
    }
    if (snapshots.length > 0) {
      for (const name of snapshots) {
        await webapp_client.conat_client.hub.projects.deleteSnapshot({
          browser_id: webapp_client.browser_id,
          project_id: projectId,
          name,
          timeout: SNAPSHOT_DELETE_TIMEOUT_MS,
        });
      }
    }
    if (nonSnapshotPaths.length > 0) {
      await fs().rm(nonSnapshotPaths, { force: true, recursive: true, sudo });
    }

    log({
      event: "file_action",
      action: "deleted",
      files: paths,
    });
    setActivity({
      id,
      status: `Successfully deleted ${mesg}.`,
      stop: "",
    });
  } catch (err) {
    if (isFreshAuthRequiredError(err)) {
      setActivity({ id, stop: "" });
      throw err;
    }
    setActivity({
      id,
      error: `Error deleting ${mesg} -- ${err}`,
      stop: "",
    });
  }
}

// Throws if the listing was cut off, after deleting the matches it did find.
export async function deleteMatchingFiles({
  path,
  filter,
  recursive,
  fs,
  deleteFiles,
}: {
  path: string;
  filter: (path: string) => boolean;
  recursive?: boolean;
  fs: () => FilesystemClient;
  deleteFiles: (opts: { paths: string[] }) => Promise<void>;
}): Promise<string[]> {
  const options: string[] = ["-H", "-I"];
  if (!recursive) {
    options.push("-d", "1");
  }
  const { stdout, truncated } = await fs().fd(path, { options });
  const paths = Buffer.from(stdout)
    .toString()
    .split("\n")
    .slice(0, -1)
    .map((p) => join(path, p))
    .filter(filter);
  if (paths.length > 0) {
    await deleteFiles({ paths });
  }
  if (truncated) {
    // A partial list doesn't show which other files match.
    throw Error(
      "The search for files to remove was stopped early, so some may still be there.",
    );
  }
  return paths;
}
