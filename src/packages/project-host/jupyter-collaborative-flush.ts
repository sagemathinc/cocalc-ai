/*
 * This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 * License: MS-RSL - see LICENSE.md for details
 */

import { createHash } from "node:crypto";
import getLogger from "@cocalc/backend/logger";
import { sha1 } from "@cocalc/backend/sha1";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Client } from "@cocalc/conat/core/client";
import type { CollaborativeNotebookSourceVersion } from "@cocalc/conat/files/file-server";
import {
  fsClient,
  fsSubject,
  type FilesystemClient,
} from "@cocalc/conat/files/fs";
import { SyncClient } from "@cocalc/conat/sync-doc/sync-client";
import { SYNCDB_OPTIONS } from "@cocalc/jupyter/redux/sync";
import {
  JUPYTER_RUNTIME_IPYNB_SAVE_KEY_PREFIX,
  openJupyterRuntimeState,
  type JupyterRuntimeIpynbSave,
} from "@cocalc/jupyter/redux/runtime-state";
import { SyncDB } from "@cocalc/sync/editor/db";
import type { DBDocument } from "@cocalc/sync/editor/db/doc";
import { ipynbPath, syncdbPath } from "@cocalc/util/jupyter/names";
import { DEFAULT_PROJECT_RUNTIME_HOME } from "@cocalc/util/project-runtime";
import { portableJupyterIpynb, saveJupyterIpynb } from "./jupyter-ipynb";
import {
  isSavedNotebook,
  jupyterNotebookContents,
} from "./jupyter-notebook-contents";
import {
  LARGE_NOTEBOOK_BYTES,
  loadNotebookPictures,
  notebookPictureStore,
  notebookRoom,
  type NotebookPictureStore,
} from "./jupyter-notebook-pictures";

const logger = getLogger("project-host:jupyter-collaborative-flush");

const DEFAULT_MAX_NOTEBOOKS = 500;
const MAX_SCANNED_ENTRIES = 20_000;
const MAX_SAVE_ATTEMPTS = 3;
const STABILITY_DELAY_MS = 75;

function normalizeSourcePath(raw: string): string {
  const normalized = path.posix.normalize(`${raw ?? ""}`.trim());
  if (
    !normalized ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    path.posix.isAbsolute(normalized)
  ) {
    throw new Error(`invalid collaborative flush path: ${raw}`);
  }
  return normalized === "." ? "" : normalized;
}

function isNotebookPath(value: string): boolean {
  return (
    value.endsWith(".ipynb") && !value.split("/").includes(".ipynb_checkpoints")
  );
}

export async function findJupyterNotebooks({
  filesystem,
  paths,
  max_notebooks = DEFAULT_MAX_NOTEBOOKS,
}: {
  filesystem: FilesystemClient;
  paths: string[];
  max_notebooks?: number;
}): Promise<string[]> {
  const limit = Math.max(1, Math.floor(max_notebooks));
  const pending = Array.from(new Set(paths.map(normalizeSourcePath))).reverse();
  const notebooks = new Set<string>();
  let scanned = 0;
  while (pending.length) {
    const current = pending.pop()!;
    scanned += 1;
    if (scanned > MAX_SCANNED_ENTRIES) {
      throw new Error(
        `collaborative notebook scan exceeded ${MAX_SCANNED_ENTRIES} entries`,
      );
    }
    const info = await filesystem.lstat(current);
    if (info.isSymbolicLink()) continue;
    if (info.isFile()) {
      if (isNotebookPath(current)) {
        notebooks.add(current);
        if (notebooks.size > limit) {
          throw new Error(
            `collection contains more than ${limit} Jupyter notebooks`,
          );
        }
      }
      continue;
    }
    if (!info.isDirectory()) continue;
    const entries = (await filesystem.readdir(current, {
      withFileTypes: true,
    })) as unknown as Array<{ name: string }>;
    for (const entry of entries) {
      if (entry.name === ".ipynb_checkpoints") continue;
      pending.push(path.posix.join(current, entry.name));
    }
  }
  return Array.from(notebooks).sort();
}

function sha256Version(bytes: Buffer) {
  return {
    sha256: createHash("sha256").update(bytes).digest("hex"),
    bytes: bytes.length,
  };
}

async function readBytes(
  filesystem: FilesystemClient,
  notebook_path: string,
): Promise<Buffer> {
  const value = await filesystem.readFile(notebook_path);
  return Buffer.isBuffer(value) ? value : Buffer.from(value as string, "utf8");
}

// When the newest edit in the notebook's live history was made (ms): the
// latest wall time of any version (with several heads, or an author clock
// that went back, the newest version is not necessarily the latest).
function lastEditMs(doc: SyncDB): number {
  let last = 0;
  for (const version of doc.versions()) {
    last = Math.max(last, doc.wallTime(version) ?? doc.patchTime(version));
  }
  return last;
}

// How far the clock of an edit's author may be off the host's (edit times
// come from their authors' clocks: SyncClient.server_time is the local clock
// outside the browser).  A file and an edit closer in time than this can't
// be ordered by time.
export const CLOCK_SKEW_MS = 5 * 60_000;

// What CoCalc records of its own saves of a notebook's .ipynb (the notebook's
// runtime state, see JupyterRuntimeIpynbSave), kept while it is in use.
export interface IpynbSave {
  sha1: string;
  // the file's modification time right after the save, if it could be read
  mtimeMs?: number;
}
export interface IpynbSaves {
  // the recorded saves; undefined if they can't be read
  saves(): Promise<IpynbSave[] | undefined>;
  record(save: {
    sha1?: string;
    sha256?: string;
    mtimeMs?: number;
  }): Promise<void>;
}

// Whether the file on disk is one of CoCalc's recorded saves, by the rule the
// notebook's editors use (isIpynbSave in jupyter/redux/actions.ts), except
// that its bytes must always match a recorded save:
// - with known times, only if it wasn't modified after the newest recorded
//   save: the bytes of an older save written again later (a git checkout, a
//   copy of an old file) are a change made outside CoCalc;
// - by its bytes alone only when the times can't be used (the matching save
//   or the file has no modification time).
export function isRecordedSave({
  diskSha1,
  diskModifiedMs,
  saves,
}: {
  diskSha1: string;
  diskModifiedMs?: number;
  saves: IpynbSave[];
}): boolean {
  const matching = saves.filter((save) => save.sha1 === diskSha1);
  if (matching.length == 0) return false;
  if (matching.some((save) => !Number.isFinite(save.mtimeMs))) return true;
  if (diskModifiedMs == null || !Number.isFinite(diskModifiedMs)) return true;
  const newest = Math.max(
    ...saves.map((save) => save.mtimeMs ?? Number.NEGATIVE_INFINITY),
  );
  return diskModifiedMs <= newest;
}

// Which is newer, the notebook's live history or its file on disk:
// - "history": the file is one of CoCalc's recorded saves (isRecordedSave),
//   or (with none
//   recorded) older than the newest edit by more than the clock skew; the
//   history is saved over it, so that its newest edits are collected.
// - "disk": the file was modified more than the clock skew after the newest
//   edit, so it is a change made outside CoCalc's live editor (JupyterLab, a
//   terminal, an upload, git) that the history hasn't seen yet (it is
//   imported when the notebook is next opened).  Saving the history over it
//   would revert that change, in what is collected and in the file itself.
// - "conflict": neither can be told (too close in time; or a file CoCalc
//   didn't write while saves are recorded, but not clearly later than the
//   newest edit), so the notebook isn't collected rather than losing either.
// As the browser decides whether to load a notebook from disk
// (decideInitialWatchSource in frontend/jupyter/watch-policy.ts), but with
// the clock skew taken into account and by content where it can be.
export type NotebookAuthority = "history" | "disk" | "conflict";

export function notebookAuthority({
  diskSha1,
  saves,
  diskModifiedMs,
  lastEditMs,
}: {
  diskSha1: string;
  saves?: IpynbSave[];
  diskModifiedMs?: number;
  lastEditMs: number;
}): NotebookAuthority {
  if (saves != null && isRecordedSave({ diskSha1, diskModifiedMs, saves })) {
    return "history";
  }
  if (diskModifiedMs == null) {
    // nothing to tell by (as before this check existed)
    return saves != null && saves.length > 0 ? "conflict" : "history";
  }
  if (diskModifiedMs > lastEditMs + CLOCK_SKEW_MS) return "disk";
  if (
    (saves == null || saves.length == 0) &&
    diskModifiedMs < lastEditMs - CLOCK_SKEW_MS
  ) {
    return "history";
  }
  return "conflict";
}

export class NotebookCollectConflict extends Error {
  constructor(notebook_path: string, lastEditMs: number, modified?: number) {
    super(
      `"${notebook_path}" was changed both in CoCalc (newest edit ${new Date(
        lastEditMs,
      ).toISOString()}) and outside it (file modified ${
        modified == null
          ? "at an unknown time"
          : new Date(modified).toISOString()
      }), and which is newer can't be told: open it in CoCalc, which reconciles the two, then collect again`,
    );
    this.name = "NotebookCollectConflict";
  }
}

// When the file on disk was last modified (ms), if that can be told.
async function diskModifiedMs(
  filesystem: FilesystemClient,
  notebook_path: string,
): Promise<number | undefined> {
  try {
    const { mtimeMs } = await filesystem.stat(notebook_path);
    return Number.isFinite(mtimeMs) ? mtimeMs : undefined;
  } catch {
    return;
  }
}

async function diskBytes(
  filesystem: FilesystemClient,
  notebook_path: string,
): Promise<number> {
  try {
    return (await filesystem.stat(notebook_path)).size ?? 0;
  } catch {
    return 0;
  }
}

function parseNotebook(text: string): any {
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

export async function flushJupyterNotebook({
  project_id,
  notebook_path,
  actor_account_id,
  filesystem,
  syncClient,
  ipynbSaves,
  pictures,
}: {
  project_id: string;
  notebook_path: string;
  actor_account_id: string;
  filesystem: FilesystemClient;
  syncClient: SyncClient;
  ipynbSaves?: IpynbSaves;
  pictures?: NotebookPictureStore;
}): Promise<CollaborativeNotebookSourceVersion | undefined> {
  // Filesystem scans return paths relative to the project volume, while sync
  // documents use the canonical path visible inside the project runtime.
  const sync_path = syncdbPath(
    path.posix.join(DEFAULT_PROJECT_RUNTIME_HOME, notebook_path),
  );
  const doc = new SyncDB({
    project_id,
    client: syncClient,
    fs: filesystem,
    noBackendFsWatch: true,
    trustedAccountId: actor_account_id,
    ...SYNCDB_OPTIONS,
    cursors: false,
    path: sync_path,
  });
  const room = notebookRoom(notebook_path);
  try {
    await doc.wait_until_ready();
    if (doc.newestVersion() == null) {
      return;
    }
    for (let attempt = 1; attempt <= MAX_SAVE_ATTEMPTS; attempt += 1) {
      await delay(STABILITY_DELAY_MS);
      const version = doc.newestVersion();
      if (version == null) return;
      if ((await diskBytes(filesystem, notebook_path)) > LARGE_NOTEBOOK_BYTES) {
        await room.take();
      }
      // Decided on the file and history as they are now, and again on each
      // attempt: either may change while this waits.
      const onDisk = await readBytes(filesystem, notebook_path);
      const modified = await diskModifiedMs(filesystem, notebook_path);
      const saves = await ipynbSaves?.saves();
      if (doc.newestVersion() !== version) {
        continue;
      }
      const lastEdit = lastEditMs(doc);
      const text = onDisk.toString("utf8");
      const parsed = parseNotebook(text);
      const authority = notebookAuthority({
        diskSha1: sha1(text),
        saves,
        diskModifiedMs: modified,
        lastEditMs: lastEdit,
      });
      if (authority == "disk") {
        logger.warn(
          "collecting a notebook as it is on disk: it is newer than its live history",
          {
            project_id,
            notebook_path,
            modified,
            lastEdit,
            recordedSaves: saves?.length ?? 0,
          },
        );
        return {
          path: notebook_path,
          sync_path,
          version,
          ...sha256Version(onDisk),
          saved_at: new Date(modified!).toISOString(),
          from_disk: true,
        };
      }
      const { blob_store, missing } = await loadNotebookPictures({
        doc: doc.get_doc() as DBDocument,
        onDisk: parsed,
        fileBytes: onDisk.length,
        notebook_path,
        // Only what is saved needs the pictures the file doesn't have: a file
        // without them isn't what CoCalc saves for this history.
        store: authority == "history" ? pictures : undefined,
        room,
      });
      if (doc.newestVersion() !== version) {
        continue;
      }
      const contents = jupyterNotebookContents(
        doc.get_doc() as DBDocument,
        parsed,
        blob_store,
      );
      // (comparing also loads the images pasted into text cells)
      if (authority == "conflict") await room.take();
      if (
        authority == "conflict" &&
        missing.length == 0 &&
        isSavedNotebook(
          parsed,
          await portableJupyterIpynb({
            project_id,
            ipynb: JSON.parse(contents),
            previousIpynb: parsed,
          }),
        )
      ) {
        // Nothing to decide: the file has the history's newest edits, and
        // nothing else.  (The normal state of finished homework: saved right
        // after the last edit, with the record of saves long gone.)
        return {
          path: notebook_path,
          sync_path,
          version,
          ...sha256Version(onDisk),
          saved_at: new Date().toISOString(),
        };
      }
      if (authority == "conflict") {
        logger.warn(
          "not collecting a notebook: changed both in CoCalc and on disk",
          {
            project_id,
            notebook_path,
            modified,
            lastEdit,
            recordedSaves: saves?.length ?? 0,
          },
        );
        throw new NotebookCollectConflict(notebook_path, lastEdit, modified);
      }
      if (missing.length) {
        logger.warn("saving a notebook without pictures that are gone", {
          project_id,
          notebook_path,
          missing: missing.length,
        });
      }
      let saved;
      try {
        // Only over exactly the file decided on above: one changed since
        // (e.g., written outside CoCalc meanwhile) is decided on again.
        saved = await saveJupyterIpynb({
          project_id,
          path: notebook_path,
          ipynb: JSON.parse(contents),
          fs: filesystem,
          baseContents: text,
        });
      } catch (err) {
        if ((err as any)?.code === "ETAG_MISMATCH") {
          logger.debug("notebook changed on disk while being saved; again", {
            project_id,
            notebook_path,
          });
          continue;
        }
        throw err;
      }
      // so that it is known as CoCalc's save, by clients and later flushes
      await ipynbSaves?.record(saved ?? {});
      if (doc.newestVersion() !== version) {
        continue;
      }
      const bytes = await readBytes(filesystem, notebook_path);
      if (doc.newestVersion() !== version) {
        continue;
      }
      return {
        path: notebook_path,
        sync_path,
        version,
        ...sha256Version(bytes),
        saved_at: new Date().toISOString(),
        ...(missing.length ? { missing_pictures: missing.length } : undefined),
      };
    }
    throw new Error(
      `Jupyter notebook kept changing while being collected: ${notebook_path}`,
    );
  } finally {
    room.release();
    await doc.close();
  }
}

// CoCalc's recorded saves of a notebook, in its runtime state (opened as its
// clients open it, under the notebook's path in the project runtime).
export function runtimeIpynbSaves({
  client,
  project_id,
  notebook_path,
}: {
  client: Client;
  project_id: string;
  notebook_path: string;
}): IpynbSaves & { close(): Promise<void> } {
  let state: Awaited<ReturnType<typeof openJupyterRuntimeState>> | undefined;
  const open = async () =>
    (state ??= await openJupyterRuntimeState({
      project_id,
      path: ipynbPath(
        path.posix.join(DEFAULT_PROJECT_RUNTIME_HOME, notebook_path),
      ),
      client,
    }));
  return {
    saves: async () => {
      try {
        const all = (await open()).getAll() as Record<string, any>;
        const saves: IpynbSave[] = [];
        for (const [key, save] of Object.entries(all)) {
          if (
            key.startsWith(JUPYTER_RUNTIME_IPYNB_SAVE_KEY_PREFIX) &&
            save?.sha1
          ) {
            saves.push(
              Number.isFinite(save.mtimeMs)
                ? { sha1: save.sha1, mtimeMs: save.mtimeMs }
                : { sha1: save.sha1 },
            );
          }
        }
        return saves;
      } catch (err) {
        logger.debug("recorded notebook saves are not available", {
          project_id,
          notebook_path,
          err: `${err}`,
        });
        return;
      }
    },
    record: async ({ sha1, sha256, mtimeMs }) => {
      if (!sha1) return;
      try {
        const save: JupyterRuntimeIpynbSave = { sha1, savedAt: Date.now() };
        if (sha256) save.sha256 = sha256;
        if (Number.isFinite(mtimeMs)) save.mtimeMs = mtimeMs;
        const runtime = await open();
        // (the state is typed by its fixed keys; saves are keyed by hash)
        runtime.set(
          `${JUPYTER_RUNTIME_IPYNB_SAVE_KEY_PREFIX}${sha1}`,
          save as any,
        );
        await runtime.save();
      } catch (err) {
        logger.debug("could not record a notebook save", {
          project_id,
          notebook_path,
          err: `${err}`,
        });
      }
    },
    close: async () => {
      await state?.close();
    },
  };
}

export async function flushJupyterNotebooksToDisk({
  client,
  project_id,
  paths,
  actor_account_id,
  max_notebooks,
}: {
  client: Client;
  project_id: string;
  paths: string[];
  actor_account_id: string;
  max_notebooks?: number;
}): Promise<{ notebooks: CollaborativeNotebookSourceVersion[] }> {
  const filesystem = fsClient({
    client,
    subject: fsSubject({ project_id }),
  });
  const notebookPaths = await findJupyterNotebooks({
    filesystem,
    paths,
    max_notebooks,
  });
  const syncClient = new SyncClient(client);
  try {
    const notebooks: CollaborativeNotebookSourceVersion[] = [];
    // Deliberately not caught per notebook: a notebook that can't be
    // collected (e.g., NotebookCollectConflict) fails the whole flush, so
    // nothing of this project is collected rather than collecting it without
    // that notebook, unnoticed.
    for (const notebook_path of notebookPaths) {
      const saves = runtimeIpynbSaves({ client, project_id, notebook_path });
      const pictures = notebookPictureStore({
        client,
        project_id,
        notebook_path,
      });
      try {
        const result = await flushJupyterNotebook({
          project_id,
          notebook_path,
          actor_account_id,
          filesystem,
          syncClient,
          ipynbSaves: saves,
          pictures,
        });
        if (result) notebooks.push(result);
      } finally {
        pictures.close();
        await saves.close();
      }
    }
    return { notebooks };
  } finally {
    syncClient.close();
  }
}
