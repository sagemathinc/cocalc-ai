/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/*
The edit history (TimeTravel) of a file, in a JSON form for analysis outside
CoCalc: every change (when, by whom and the patch) and the whole document at
some versions.  Used by a course's export of an assignment's history and by
the CLI.
*/

import { filename_extension } from "@cocalc/util/misc";
import { normalizeAbsolutePath } from "@cocalc/util/path-model";
import { DEFAULT_PROJECT_RUNTIME_HOME } from "@cocalc/util/project-runtime";
import { projectApiClient } from "@cocalc/conat/project/api";
import type { Client as ConatClient } from "@cocalc/conat/core/client";
import { syncdbPath } from "@cocalc/util/jupyter/names";
import type { HistoryEntry } from "@cocalc/sync/editor/generic/export";

export const EDIT_HISTORY_FORMAT = "cocalc-edit-history";
export const EDIT_HISTORY_FORMAT_VERSION = 1;

// The whole document is included every this many versions (and at the last
// one), so its state over time can be read without replaying patches.
export const STATE_EVERY = 100;

// For people analyzing an export: what FileEditHistory holds.
export const HISTORY_FORMAT_DESCRIPTION = [
  "For each file, versions[] is its edit history, oldest first.",
  "A version: time_utc, account_id (who made it; the project's id for a change loaded from the file on disk, from_file), id (the version), patch_length (a measure of how much changed) and patch.",
  "A patch is CoCalc's compressed diff of the document. For text: a list of [diffs, start1, start2, length1, length2], with diffs a list of [op, text] (op -1 deleted, 0 kept, 1 inserted).",
  "For a notebook (a table of records: cells and settings): [1, records] sets those records' fields, where a string field such as a cell's input may be a text diff as above; [-1, records] deletes records.",
  "A version with is_snapshot holds the whole document, not a change.",
  `states[] holds the whole document every ${STATE_EVERY} versions and at the last one (a notebook as one JSON record per line).`,
  "complete is false if older history could not be loaded.",
];

const OPEN_TIMEOUT_MS = 60_000;

// How to open a file's history: which document holds it, and its type.
export interface HistoryDocument {
  // the document whose history it is (a notebook's is a hidden syncdb)
  history_path: string;
  doctype: "syncstring" | "syncdb";
  primary_keys?: string[];
  string_cols?: string[];
}

const SYNCDB_EXTENSIONS: {
  [ext: string]: Omit<HistoryDocument, "history_path">;
} = {
  ipynb: {
    doctype: "syncdb",
    primary_keys: ["type", "id"],
    string_cols: ["input"],
  },
  tasks: {
    doctype: "syncdb",
    primary_keys: ["task_id"],
    string_cols: ["desc"],
  },
  board: { doctype: "syncdb", primary_keys: ["id"], string_cols: ["str"] },
  slides: { doctype: "syncdb", primary_keys: ["id"], string_cols: ["str"] },
};

// Chats keep their history in another kind of document (not exported).
const UNSUPPORTED_EXTENSIONS = new Set(["chat", "sage-chat"]);

export function historyDocument(path: string): HistoryDocument | undefined {
  const ext = filename_extension(path).toLowerCase();
  if (UNSUPPORTED_EXTENSIONS.has(ext)) return;
  const syncdb = SYNCDB_EXTENSIONS[ext];
  if (syncdb != null) {
    return {
      ...syncdb,
      history_path: ext === "ipynb" ? syncdbPath(path) : path,
    };
  }
  return { history_path: path, doctype: "syncstring" };
}

// What is used of a SyncDoc (and so what tests provide).
export interface HistoryDoc {
  loadMoreHistory(opts: { all: boolean }): Promise<boolean>;
  hasFullHistory(): boolean;
  export_history(opts: {
    patches: boolean;
    patch_lengths: boolean;
    details: boolean;
  }): HistoryEntry[];
  versions(): string[];
  version(id: string): { to_str(): string };
  close(): void | Promise<void>;
}

export type OpenHistoryDoc = (opts: {
  project_id: string;
  doc: HistoryDocument;
}) => Promise<HistoryDoc>;

export interface FileEditHistory {
  path: string;
  // the document the history was read from
  history_path?: string;
  doctype?: string;
  // false if older history could not be loaded (e.g., it was trimmed)
  complete?: boolean;
  // every change, oldest first: when, by whom, and the patch
  versions?: HistoryEntry[];
  // the whole document at some versions (see STATE_EVERY)
  states?: { id: string; index: number; content: string }[];
  error?: string;
}

// A document's history is kept under its absolute path, so a path relative
// to the project's home must be made absolute to find it (opened as relative,
// it would be another, empty document).
export function absoluteDocumentPath(path: string, home: string): string {
  return normalizeAbsolutePath(path, home);
}

export async function fileEditHistory({
  project_id,
  path,
  home,
  open,
}: {
  project_id: string;
  // absolute, or relative to home
  path: string;
  // the project's home directory
  home: string;
  open: OpenHistoryDoc;
}): Promise<FileEditHistory> {
  const doc = historyDocument(absoluteDocumentPath(path, home));
  if (doc == null) {
    return {
      path,
      error: "the edit history of this type of file isn't exported",
    };
  }
  const result: FileEditHistory = {
    path,
    history_path: doc.history_path,
    doctype: doc.doctype,
  };
  let syncdoc: HistoryDoc | undefined;
  try {
    syncdoc = await open({ project_id, doc });
    await syncdoc.loadMoreHistory({ all: true });
    result.complete = syncdoc.hasFullHistory();
    result.versions = syncdoc.export_history({
      patches: true,
      patch_lengths: true,
      details: true,
    });
    const ids = syncdoc.versions();
    result.states = [];
    for (let index = 0; index < ids.length; index++) {
      if ((index + 1) % STATE_EVERY == 0 || index == ids.length - 1) {
        result.states.push({
          id: `${ids[index]}`,
          index,
          content: syncdoc.version(ids[index]).to_str(),
        });
      }
    }
  } catch (err) {
    result.error = `${err}`;
  } finally {
    try {
      await syncdoc?.close();
    } catch {
      // the history was read; closing it is not part of the export
    }
  }
  return result;
}

// The project's home directory as its runtime reports it: what its editors
// use for the absolute paths its documents' histories are kept under.  A
// project that isn't running can't report it; then this is the home that
// project hosts' file servers give every project (homeAliases in
// project-host/file-server-sandbox-policy.ts), and reported is false.
export async function projectHomeDirectory({
  client,
  project_id,
  timeout = 15_000,
}: {
  client: ConatClient;
  project_id: string;
  timeout?: number;
}): Promise<{ home: string; reported: boolean }> {
  try {
    const api = projectApiClient({ client, project_id, timeout });
    if (await api.isReady()) {
      const config: any = await api.system.configuration("main");
      const home = `${config?.capabilities?.homeDirectory ?? ""}`.trim();
      if (home.startsWith("/")) {
        return { home: normalizeAbsolutePath(home), reported: true };
      }
    }
  } catch {
    // not running, or too old to say
  }
  return { home: DEFAULT_PROJECT_RUNTIME_HOME, reported: false };
}

export function homeNotReportedWarning(home: string): string {
  return `the project didn't report its home directory (is it running?), so relative paths were taken to be in ${home}`;
}

export const INCOMPLETE_WARNING = "older history could not be loaded";

// What is used of a conat client: opening sync documents in a project.
export interface SyncDocClient {
  sync: { string(opts: any): any; db(opts: any): any };
}

// Opens a document only to read its history: nothing is written to its
// history (historyReadOnly), the file isn't touched and no file use is
// recorded.  The client must be routed to the project's host.
export async function openHistoryDoc({
  client,
  project_id,
  doc,
}: {
  client: SyncDocClient;
  project_id: string;
  doc: HistoryDocument;
}): Promise<HistoryDoc> {
  const opts = {
    project_id,
    path: doc.history_path,
    historyReadOnly: true,
    noSaveToDisk: true,
    noBackendFsWatch: true,
    document_activity_interval: 0,
  };
  const syncdoc: any =
    doc.doctype == "syncdb"
      ? client.sync.db({
          ...opts,
          primary_keys: doc.primary_keys!,
          string_cols: doc.string_cols ?? [],
        })
      : client.sync.string(opts);
  if (syncdoc.get_state() != "ready") {
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(Error("timed out opening its history")),
          OPEN_TIMEOUT_MS,
        );
        syncdoc.once("ready", () => {
          clearTimeout(timer);
          resolve();
        });
        syncdoc.once("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });
    } catch (err) {
      await syncdoc.close();
      throw err;
    }
  }
  return syncdoc;
}
