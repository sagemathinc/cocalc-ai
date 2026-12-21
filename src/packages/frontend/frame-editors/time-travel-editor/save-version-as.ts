/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/*
Save the version of a document shown in TimeTravel as a new file in the same
project, so it can be printed, exported or downloaded with the usual tools.
The original file and its history are never modified.

- Plain text documents: the version's string *is* the file content, so it is
  written directly.
- Structured (syncdb) documents such as Jupyter notebooks: the on-disk format
  differs from the history's string form (e.g., .ipynb JSON versus the
  internal jsonl records).  Instead of converting, we copy the original file to
  the new path (so metadata like the kernel comes along), open the copy in the
  background, replace its live content with the version exactly like
  "Restore This Version" does, and let the editor write it to disk.
*/

import { redux } from "@cocalc/frontend/app-framework";
import { webapp_client } from "@cocalc/frontend/webapp-client";
import type { Document } from "@cocalc/sync/editor/generic/types";
import { until } from "@cocalc/util/async-utils";
import { filename_extension, path_split } from "@cocalc/util/misc";
import { displayPath, normalizeAbsolutePath } from "@cocalc/util/path-model";
import { isObjectDoc } from "./view-document";

// Which documents may be saved as a new file: plain text files, and among
// structured (syncdb) documents only Jupyter notebooks. A structured copy is
// opened in a live editor, and some editors act on other projects or people
// when loaded: a course file reconfigures student projects and (re)sends
// invitations from its stored roster, so an old version could email students
// who left the course or give a removed student access again. Other
// structured types (.tasks, .board, .chat, ...) are left out until their
// editors are reviewed for side effects on load.
const SAVE_VERSION_AS_STRUCTURED_EXTENSIONS = new Set(["ipynb"]);
// Known structured types, refused even if their editor isn't registered yet
// (so the decision never depends on load order).
const SAVE_VERSION_AS_REFUSED_EXTENSIONS = new Set([
  "course",
  "tasks",
  "board",
  "chat",
  "sage-chat",
  "slides",
  "sage-jupyter2",
]);

export function canSaveVersionAs(docpath: string): boolean {
  const ext = filename_extension(docpath).toLowerCase();
  if (SAVE_VERSION_AS_STRUCTURED_EXTENSIONS.has(ext)) return true;
  if (SAVE_VERSION_AS_REFUSED_EXTENSIONS.has(ext)) return false;
  return !isObjectDoc(docpath);
}

// How long to wait for the background editor of the new file to be ready.
const OPEN_TIMEOUT_MS = 60_000;

function pad2(n: number): string {
  return `${n}`.padStart(2, "0");
}

// YYYY-MM-DD-HHMM in the browser's local time, which is how TimeTravel shows
// the version's time to the user.
export function formatVersionStamp(time: Date | number): string {
  const d = typeof time === "number" ? new Date(time) : time;
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(
    d.getDate(),
  )}-${pad2(d.getHours())}${pad2(d.getMinutes())}`;
}

// /dir/hw1.ipynb at 2026-12-18 13:42 --> /dir/hw1-2026-12-18-1342.ipynb
export function defaultSaveVersionAsPath(
  docpath: string,
  time: Date | number,
): string {
  const { head, tail } = path_split(docpath);
  const stamp = formatVersionStamp(time);
  const ext = filename_extension(tail);
  const base = ext ? tail.slice(0, tail.length - ext.length - 1) : tail;
  const name = ext && base ? `${base}-${stamp}.${ext}` : `${tail}-${stamp}`;
  return head ? `${head}/${name}` : name;
}

function isInside(path: string, root: string): boolean {
  return root === "/" || path === root || path.startsWith(`${root}/`);
}

// Turns what the user typed into an absolute path in the project, or explains
// why it can't be used.  Relative paths are relative to the original file's
// directory and "~" is the project's home directory.  The result must stay in
// the home directory (or the original file's directory, for files outside of
// home), must differ from the original and, for structured documents, must
// keep the extension so the same editor opens it.
export function resolveSaveVersionAsPath({
  input,
  docpath,
  home,
}: {
  input: string;
  docpath: string;
  home: string;
}): { path: string; error?: undefined } | { path?: undefined; error: string } {
  const value = input.trim();
  if (!value) {
    return { error: "Enter a name for the new file." };
  }
  if (value.endsWith("/")) {
    return { error: "Enter a file name, not a directory." };
  }
  const homeDir = normalizeAbsolutePath(home);
  const original = normalizeAbsolutePath(docpath);
  const dir = normalizeAbsolutePath(path_split(original).head || "/");
  let expanded = value;
  if (value === "~") {
    expanded = homeDir;
  } else if (value.startsWith("~/")) {
    expanded = `${homeDir}/${value.slice(2)}`;
  }
  const path = normalizeAbsolutePath(expanded, dir);
  if (path === homeDir || path === dir || path === "/") {
    return { error: "Enter a file name, not a directory." };
  }
  if (!isInside(path, homeDir) && !isInside(path, dir)) {
    return {
      error: "The new file must be inside the project's home directory.",
    };
  }
  if (path === original) {
    return {
      error: "Choose a name different from the original file.",
    };
  }
  const ext = filename_extension(original);
  if (isObjectDoc(original) && filename_extension(path) !== ext) {
    return { error: `The new file name must end in .${ext}.` };
  }
  // The new file opens in the editor for its own extension, so a text
  // version must not be saved under a name that opens in a refused
  // structured editor (e.g. "notes.course").
  if (!canSaveVersionAs(path)) {
    return {
      error: `Files ending in .${filename_extension(path)} can't be created this way; choose another name.`,
    };
  }
  return { path };
}

export function defaultSaveVersionAsInput({
  docpath,
  time,
  home,
}: {
  docpath: string;
  time: Date | number;
  home: string;
}): string {
  return displayPath(defaultSaveVersionAsPath(docpath, time), home);
}

export class SaveVersionAsTargetExistsError extends Error {
  constructor(public readonly path: string) {
    super(`A file named ${path} already exists.`);
    this.name = "SaveVersionAsTargetExistsError";
  }
}

// The new file was created as a copy of the original, but replacing its
// content with the selected version failed.  We leave the copy in place
// (deleting a file the user may already have open is worse) and say so.
// The new notebook has the selected version in its editor, but it was not
// (yet) written to disk, e.g. because of a save conflict that needs the user.
export class SaveVersionAsNotSavedError extends Error {
  constructor(
    public readonly path: string,
    reason: string,
  ) {
    super(
      `${path} has the selected version open in its editor, but it is not saved to disk yet (${reason}). Save it before printing or downloading.`,
    );
    this.name = "SaveVersionAsNotSavedError";
  }
}

export class SaveVersionAsRestoreError extends Error {
  constructor(
    public readonly path: string,
    cause: unknown,
  ) {
    super(
      `Created ${path} as a copy of the current file, but could not replace its content with the selected version: ${cause}`,
    );
    this.name = "SaveVersionAsRestoreError";
  }
}

// Same lookup TimeTravel uses for the original file's live document.
export function getSyncDocFromEditorActions(actions) {
  if (actions.path?.endsWith(".course")) {
    return actions.course_actions?.syncdb;
  }
  return actions._syncstring;
}

export async function saveVersionAs({
  project_id,
  docpath,
  target,
  doc,
}: {
  project_id: string;
  docpath: string;
  target: string;
  doc: Document;
}): Promise<void> {
  if (!canSaveVersionAs(docpath)) {
    throw Error("this kind of file cannot be saved as a new file");
  }
  const projectActions = redux.getProjectActions(project_id);
  const fs = projectActions.fs();
  if (await fs.exists(target)) {
    throw new SaveVersionAsTargetExistsError(target);
  }
  if (!isObjectDoc(docpath)) {
    await createTextFileExclusive({
      project_id,
      fs,
      target,
      content: doc.to_str(),
    });
  } else {
    if (await fs.exists(docpath)) {
      // dereference: the copy is always a regular file of its own, never a
      // symlink to (and so an alias of) the original notebook
      await fs.cp(docpath, target, {
        errorOnExist: true,
        force: false,
        dereference: true,
      });
    } else {
      // The original was deleted; an empty file is a valid starting point
      // for every structured editor (e.g., Jupyter creates a new notebook).
      await createTextFileExclusive({ project_id, fs, target, content: "" });
    }
    try {
      await restoreVersionInto({ project_id, docpath, path: target, doc });
    } catch (err) {
      if (err instanceof SaveVersionAsNotSavedError) {
        // the version is in the new notebook's editor; let the user see it
        await projectActions.open_file({ path: target, foreground: true });
        throw err;
      }
      throw new SaveVersionAsRestoreError(target, err);
    }
  }
  await projectActions.open_file({ path: target, foreground: true });
}

// Create `target` with `content` without ever overwriting an existing file
// (or a dangling symlink) created after the existence check: write a
// temporary file next to it, then copy it with errorOnExist (an exclusive
// create), and remove the temporary file.
async function createTextFileExclusive({
  project_id,
  fs,
  target,
  content,
}: {
  project_id: string;
  fs: {
    cp: (src: string, dest: string, options?) => Promise<void>;
    rm: (path: string, options?) => Promise<void>;
  };
  target: string;
  content: string;
}): Promise<void> {
  const { head, tail } = path_split(target);
  const temp = `${head ? `${head}/` : ""}.${tail}.save-version-${Math.random()
    .toString(36)
    .slice(2)}.tmp`;
  try {
    await webapp_client.project_client.write_text_file({
      project_id,
      path: temp,
      content,
    });
    await fs.cp(temp, target, { errorOnExist: true, force: false });
  } catch (err) {
    if (`${(err as any)?.code ?? err}`.includes("EEXIST")) {
      throw new SaveVersionAsTargetExistsError(target);
    }
    throw err;
  } finally {
    try {
      await fs.rm(temp, { force: true });
    } catch {
      // best effort: a leftover hidden temp file is harmless
    }
  }
}

// How long to wait for the new notebook's save to land on disk.
const SAVE_TIMEOUT_MS = 30_000;

async function restoreVersionInto({
  project_id,
  docpath,
  path,
  doc,
}: {
  project_id: string;
  docpath: string;
  path: string;
  doc: Document;
}): Promise<void> {
  const projectActions = redux.getProjectActions(project_id);
  const fs = projectActions.fs();
  // The copy must be a regular file of its own, so it can never share the
  // original's sync identity.
  const st = await fs.lstat(path);
  if (!st.isFile()) {
    throw Error(`${path} is not a regular file`);
  }
  await projectActions.open_file({
    path,
    foreground: false,
    explicit: false,
    wait_for_ready: true,
  });
  let editorActions: any = undefined;
  let syncdoc: any = undefined;
  await until(
    () => {
      editorActions = redux.getEditorActions(project_id, path);
      syncdoc =
        editorActions == null
          ? undefined
          : getSyncDocFromEditorActions(editorActions);
      return syncdoc != null && syncdoc.get_state() != "closed";
    },
    { timeout: OPEN_TIMEOUT_MS, start: 100, max: 1000 },
  );
  // Never write the version into the original's document (e.g. if the new
  // path were collapsed onto an already open alias of the original).
  const originalActions = redux.getEditorActions(project_id, docpath);
  const originalSyncdoc =
    originalActions == null
      ? undefined
      : getSyncDocFromEditorActions(originalActions);
  if (
    (editorActions.path != null && editorActions.path !== path) ||
    (originalSyncdoc != null && originalSyncdoc === syncdoc)
  ) {
    throw Error(`${path} opened as another document; refusing to change it`);
  }
  const jupyter = editorActions.jupyter_actions;
  if (jupyter == null) {
    // Only Jupyter notebooks reach this path (see canSaveVersionAs).
    throw Error(`${path} did not open as a Jupyter notebook`);
  }
  // Also waits until the copied .ipynb has been loaded into the live
  // notebook, so that load can't overwrite the version we set below.
  await jupyter.wait_until_ready();
  // Exactly what revert does for a Document that isn't in this history.
  syncdoc.from_str(doc.to_str());
  await syncdoc.commit({ emitChangeImmediately: true });
  // save() can return without writing (not ready, a concurrent change that
  // retries, or a conflict that needs the user), so confirm it landed.
  await jupyter.save();
  await waitUntilNotebookSaved(path, jupyter);
}

async function waitUntilNotebookSaved(path: string, jupyter): Promise<void> {
  const conflict = () => jupyter.store?.get?.("ipynb_save_conflict") != null;
  if (typeof jupyter.hasPendingIpynbChanges !== "function") {
    // can't confirm the save landed: never report success blindly
    throw new SaveVersionAsNotSavedError(
      path,
      "the save could not be confirmed",
    );
  }
  const pending = () => jupyter.hasPendingIpynbChanges() === true;
  try {
    await until(
      async () => {
        if (conflict()) return true;
        if (!pending()) return true;
        await jupyter.save();
        return false;
      },
      { timeout: SAVE_TIMEOUT_MS, start: 250, max: 2000 },
    );
  } catch {
    // timed out
  }
  if (conflict()) {
    throw new SaveVersionAsNotSavedError(
      path,
      "a save conflict needs your decision",
    );
  }
  if (pending()) {
    throw new SaveVersionAsNotSavedError(
      path,
      `saving did not finish within ${Math.round(SAVE_TIMEOUT_MS / 1000)} seconds`,
    );
  }
}
