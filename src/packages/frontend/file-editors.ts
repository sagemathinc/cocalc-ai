/*
 *  This file is part of CoCalc: Copyright © 2020 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { delay } from "awaiting";

import type { IconName } from "@cocalc/frontend/components/icon";

import {
  filename_extension,
  meta_file,
  path_split,
  defaults,
  required,
} from "@cocalc/util/misc";

import { React } from "@cocalc/frontend/app-framework";

import { alert_message } from "./alerts";
import {
  getFileEditorRegistryState,
  markEditorExtensionRegistered,
  wasEditorExtensionRegistered,
} from "./file-editor-registry";
import { warnEditorLoadFailure } from "./editor-load-diagnostics";
import { EditorLoadError } from "./file-editors-error";

declare let DEBUG: boolean;

type Elt = any;

export interface FileEditorInitOptions {
  readOnlyPreview?: boolean;
  syncIdentityPathIsCanonical?: boolean;
}

/*
component : rclass|function
generator : function (path, redux, project_id) -> rclass|function
    * One or the other. Calling generator should give the component
init      : function (path, redux, project_id) -> string (redux name)
    * Should initialize all stores, actions, sync, etc

remove    : function (path, redux, project_id) -> string (redux name)
    * Should remove all stores, actions, sync, etc
*/

interface FileEditorSpec {
  icon?: IconName;
  component?: Elt | Function;
  componentAsync?: () => Promise<Elt | Function>;
  generator?: (
    path: string,
    redux: any,
    project_id: string | undefined,
  ) => Elt | Function;
  initAsync?: (
    path: string,
    redux: any,
    project_id: string | undefined,
    content?: string | FileEditorInitOptions,
  ) => Promise<string>; // returned string = redux name
  init?: (
    path: string,
    redux: any,
    project_id: string | undefined,
    content?: string | FileEditorInitOptions,
  ) => string; // returned string = redux name
  remove?:
    | ((path: string, redux: any, project_id: string | undefined) => string) // returned string = redux name  or undefined if not using redux
    | ((path: string, redux: any, project_id: string | undefined) => void);
  save?: (
    path: string,
    redux: any,
    project_id: string,
    opts?: { strict?: boolean; autosave?: boolean },
  ) => void | Promise<void>;
}

const { file_editors, altExt } = getFileEditorRegistryState();

export function icon(ext: string): string | undefined {
  // Return the icon name for the given extension, if it is defined here,
  // returns undefined otherwise.
  return file_editors[ext]?.icon;
}

interface FileEditorInfo extends FileEditorSpec {
  ext: string | readonly string[]; // extension(s) to associate the editor with
}

// component and generator could be merged. We only ever get one or the other.
export function register_file_editor(opts: FileEditorInfo): void {
  opts = defaults(opts, {
    ext: required,
    component: undefined, // react class
    componentAsync: undefined, // async function that returns a react component
    generator: undefined, // function
    init: undefined, // function
    initAsync: undefined, // async function
    remove: undefined,
    icon: "file-o",
    save: undefined,
  }); // optional; If given, doing opts.save(path, redux, project_id) should save the document.

  if (typeof opts.ext === "string") {
    opts.ext = [opts.ext];
  }

  // Assign to the extension(s)
  for (const ext of opts.ext) {
    // We just ignore this so commenting it out and making an issue.
    //   https://github.com/sagemathinc/cocalc/issues/6923
    //     if (DEBUG && file_editors[pub] && file_editors[pub][ext] != null) {
    //       console.warn(
    //         `duplicate registered extension '${pub}/${ext}' in register_file_editor`
    //       );
    //     }
    file_editors[ext] = {
      icon: opts.icon,
      component: opts.component,
      componentAsync: opts.componentAsync,
      generator: opts.generator,
      init: opts.init,
      initAsync: opts.initAsync,
      remove: opts.remove,
      save: opts.save,
    };
    markEditorExtensionRegistered(ext);
  }
}

export function unregister_file_editor(ext: string | readonly string[]): void {
  const exts = typeof ext === "string" ? [ext] : [...ext];
  for (const e of exts) {
    delete file_editors[e];
  }
}

export function has_file_editor(ext: string): boolean {
  return file_editors[ext] != null;
}

/**
 * Logs when a file extension falls back to the unknown editor.
 * This helps with debugging why an editor failed to load.
 */
function logFallback(ext: string | undefined, path: string): void {
  if (ext != null && wasEditorExtensionRegistered(ext)) {
    console.warn(
      `Editor fallback triggered: extension '${ext}' for path '${path}' was previously registered, but lookup fell through to the unknown editor`,
    );
    return;
  }
  console.warn(
    `Editor fallback triggered: No editor found for ext '${
      ext ?? "unknown"
    }' on path '${path}', using unknown editor catchall`,
  );
}

/**
 * The last two parts of a file name's extension ("todo.json" for
 * foo.todo.json), which can name an editor of their own ahead of the last
 * part's. A file named just todo.json has none: it is a JSON file.
 */
export function compoundExtension(path: string): string | undefined {
  const parts = path_split(path).tail.toLowerCase().split(".");
  if (parts.length < 3 || !parts[0] || !parts.at(-2) || !parts.at(-1)) {
    return undefined;
  }
  return parts.slice(-2).join(".");
}

/**
 * The extension that picks the editor for a path: a registered two-part
 * extension (cal.json), else the last part. Callers that open a file under
 * another identity (a canonical sync path) pass this for the path the user
 * sees, since that identity need not keep the name.
 */
export function editorExtension(path: string): string {
  const compound = compoundExtension(path);
  if (compound != null && file_editors[compound] != null) return compound;
  return filename_extension(path).toLowerCase();
}

// Get editor for given path.
function get_ed(
  project_id: string | undefined,
  path: string,
  ext?: string,
): FileEditorSpec {
  const noext = `noext-${path_split(path).tail}`.toLowerCase();
  const e = file_editors[noext]; // special case: exact filename match
  if (e != null) {
    return e;
  }
  const plain = filename_extension(path).toLowerCase();
  ext = ext ?? altExt[key(project_id, path)] ?? plain;
  // A registered two-part extension (foo.cal.json) wins over the last part,
  // unless the caller asked for some other editor.
  if (ext === plain) ext = editorExtension(path);

  // either use the one given by ext, or if there isn't one, use the '' fallback.
  let spec = file_editors[ext];
  if (spec == null) {
    // Log when falling back to unknown editor
    logFallback(ext, path);
    spec = file_editors[""];
  }
  if (spec == null) {
    // This happens if the editors haven't been loaded yet.  A valid use
    // case is you open a project and session restore creates one *background*
    // file tab, which you then close (without ever looking at the file).
    return {};
  }
  return spec;
}

// Performs things that need to happen before render
// Calls file_editors[ext].init()
// Examples of things that go here:
// - Initializing store state
// - Initializing Actions
export async function initializeAsync(
  path: string,
  redux,
  project_id: string | undefined,
  content?: string | FileEditorInitOptions,
  ext?: string,
): Promise<string | undefined> {
  const editor = get_ed(project_id, path, ext);
  if (editor.init != null) {
    return editor.init(path, redux, project_id, content);
  }
  if (editor.initAsync != null) {
    try {
      return await editor.initAsync(path, redux, project_id, content);
    } catch (err) {
      warnEditorLoadFailure({
        path,
        ext: ext ?? filename_extension(path).toLowerCase(),
        phase: "initializeAsync",
        error: err,
      });
      // Single point where all async editor load errors are reported to user
      alert_message({
        type: "error",
        title: "Editor Load Failed",
        message: `Failed to load editor for ${path}: ${err}. Please check your internet connection and refresh the page.`,
        timeout: 10,
      });
      throw err;
    }
  }
}

export function initialize(
  path: string,
  redux,
  project_id: string | undefined,
  content?: string | FileEditorInitOptions,
): string | undefined {
  const editor = get_ed(project_id, path);
  if (editor.init == null) {
    throw Error(`sync initialize not supported for ${path}`);
  }
  return editor.init(path, redux, project_id, content);
}

// This altExt gets used in the future if nothing is specified.
// This makes it so we don't have to explicitly specify ext
// for other functions like initialize and remove.
const key = (project_id, path) => `${project_id}-${path}`;
// Returns an editor instance for the path
export async function generateAsync(
  path: string,
  redux,
  project_id: string | undefined,
  ext?: string, // use instead of path ext
) {
  altExt[key(project_id, path)] = ext;
  const e = get_ed(project_id, path, ext);
  const { generator } = e;
  if (generator != null) {
    return generator(path, redux, project_id);
  }
  const { component, componentAsync } = e;
  if (component == null) {
    if (componentAsync != null) {
      try {
        return await componentAsync();
      } catch (err) {
        const error = err as Error;
        warnEditorLoadFailure({
          path,
          ext: ext ?? filename_extension(path).toLowerCase(),
          phase: "generateAsync.componentAsync",
          error,
        });
        // Single point where all async editor load errors are reported to user
        alert_message({
          type: "error",
          title: "Editor Load Failed",
          message: `Failed to load editor for ${path}: ${error}. Please check your internet connection and refresh the page.`,
          timeout: 10,
        });
        // Return error component with refresh button
        return () => React.createElement(EditorLoadError, { path, error });
      }
    }
    return () =>
      React.createElement(
        "div",
        `No editor for ${path} or fallback editor yet`,
      );
  }
  return component;
}

// Actually remove the given editor
export async function remove(
  path: string,
  redux,
  project_id: string | undefined,
): Promise<void> {
  if (path == null) {
    return; // TODO: remove when all typescript
  }
  if (typeof path !== "string") {
    // TODO: remove when all typescript
    console.warn(
      `BUG -- remove called on path of type '${typeof path}'`,
      path,
      project_id,
    );
    // see https://github.com/sagemathinc/cocalc/issues/1275
    return;
  }

  if (project_id != null) {
    // always fire off a save to disk when closing.
    save(path, redux, project_id);
  }

  if (project_id) {
    // Also free the corresponding side chat, if it was created.
    (await import("./chat/register")).remove(
      meta_file(path, "chat"),
      redux,
      project_id,
    );
  }

  const e = get_ed(project_id, path);
  // Wait until the next render cycle before actually removing,
  // to give the UI a chance to save some state (e.g., scroll positions).
  await delay(0);

  if (typeof e.remove === "function") {
    e.remove(path, redux, project_id);
    return;
  }
}

// The save function may be called to request to save contents to disk.
// It does not take a callback.  It's a non-op if no save function is registered
// or the file isn't open. With strict, editors that support it throw if
// saving to disk fails.
export async function save(
  path: string,
  redux,
  project_id: string,
  opts?: { strict?: boolean; autosave?: boolean },
): Promise<void> {
  if (path == null) {
    console.warn("WARNING: save(undefined path)"); // TODO: remove when all typescript
    return;
  }
  const projectStore = redux?.getProjectStore?.(project_id);
  if (projectStore?.has_file_been_viewed?.(path) === false) {
    // Background tabs restored into open_files can exist before their editor
    // has ever been instantiated. There is nothing meaningful to save yet.
    return;
  }
  const save = get_ed(project_id, path).save;
  if (save != null) {
    await save(path, redux, project_id, opts);
  }
}
