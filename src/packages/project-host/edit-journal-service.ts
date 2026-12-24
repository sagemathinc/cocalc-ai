/*
 * This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 * License: MS-RSL - see LICENSE.md for details
 */

import { createHash } from "node:crypto";
import { posix } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import TTL from "@isaacs/ttlcache";
import getLogger from "@cocalc/backend/logger";
import { sha1 } from "@cocalc/backend/sha1";
import type { Client } from "@cocalc/conat/core/client";
import {
  fsClient,
  fsSubject,
  type FilesystemClient,
} from "@cocalc/conat/files/fs";
import {
  parseEditJournalSubject,
  type EditJournalBatch,
  type EditJournalSaveResponse,
  type NotebookJournalSaveRequest,
  type TextJournalSaveRequest,
} from "@cocalc/conat/project/edit-journal";
import { SyncClient } from "@cocalc/conat/sync-doc/sync-client";
import { IPynbImporter } from "@cocalc/jupyter/ipynb/import-from-ipynb";
import { SYNCDB_OPTIONS } from "@cocalc/jupyter/redux/sync";
import { SyncDB } from "@cocalc/sync/editor/db";
import type { DBDocument, DbPatch } from "@cocalc/sync/editor/db/doc";
import { SyncString } from "@cocalc/sync/editor/string/sync";
import { isProjectCollaboratorGroup } from "@cocalc/conat/auth/subject-policy";
import { getRow } from "@cocalc/lite/hub/sqlite/database";
import { syncdbPath } from "@cocalc/util/jupyter/names";
import { DEFAULT_PROJECT_RUNTIME_HOME } from "@cocalc/util/project-runtime";
import {
  diskModifiedMs,
  lastEditMs,
  notebookAuthority,
  runtimeIpynbSaves,
  type IpynbSave,
  type NotebookAuthority,
} from "./jupyter-collaborative-flush";
import { jupyterNotebookContents } from "./jupyter-notebook-contents";

const logger = getLogger("project-host:edit-journal");

export const PROJECT_EDIT_JOURNAL_SUBJECT = "services.*.*.*.*.edit-journal";

const MAX_TEXT_PATCH_BYTES = 4 * 1024 * 1024;
const MAX_NOTEBOOK_BYTES = 16 * 1024 * 1024;
const MAX_NOTEBOOK_PATCH_BYTES = 8 * 1024 * 1024;
const DOCUMENT_TTL_MS = 10 * 60_000;
// how long to wait for a change of the file to arrive in its live history
const DISK_CHANGE_WAIT_MS = 5000;

type JournalDocument = SyncString | SyncDB;

interface CachedDocument {
  doc: JournalDocument;
  filesystem: FilesystemClient;
}

interface ServiceContext {
  subject?: string;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function asText(value: string | Uint8Array): string {
  return typeof value === "string"
    ? value
    : Buffer.from(value).toString("utf8");
}

function requirePath(path: string): string {
  const value = `${path ?? ""}`.trim();
  if (!value || value.includes("\0")) {
    throw new Error("path must be a nonempty filesystem path");
  }
  return value;
}

function requireBatch(batch: EditJournalBatch): void {
  if (!batch.journal_id || batch.journal_id.length > 200) {
    throw new Error("journal_id must be a nonempty bounded string");
  }
  if (!Number.isSafeInteger(batch.sequence) || batch.sequence < 0) {
    throw new Error("sequence must be a nonnegative safe integer");
  }
}

function requireSha256(value: string): void {
  if (!/^[0-9a-f]{64}$/.test(value)) {
    throw new Error("base_sha256 must be a lowercase SHA-256 digest");
  }
}

function assertPatchSize(patch: unknown, limit = MAX_TEXT_PATCH_BYTES): void {
  if (Buffer.byteLength(JSON.stringify(patch), "utf8") > limit) {
    throw new Error("edit journal patch is too large");
  }
}

function assertCollaborator({
  account_id,
  project_id,
}: {
  account_id: string;
  project_id: string;
}): void {
  const row = getRow("projects", JSON.stringify({ project_id }));
  const userEntry = row?.users?.[account_id];
  const group = typeof userEntry === "string" ? userEntry : userEntry?.group;
  if (!isProjectCollaboratorGroup(group)) {
    throw new Error(
      `account '${account_id}' is not a collaborator on project '${project_id}'`,
    );
  }
}

function journalMeta(batch: EditJournalBatch) {
  return {
    essential_edit_journal: {
      journal_id: batch.journal_id,
      sequence: batch.sequence,
    },
  };
}

function immutableValue(value: any): any {
  return value?.toJS instanceof Function ? value.toJS() : value;
}

function notebookTarget(current: DBDocument, notebook: any): DBDocument {
  const importer = new IPynbImporter();
  importer.import({ ipynb: JSON.parse(JSON.stringify(notebook)) });
  let target = current.delete({ type: "cell" });
  for (const cell of Object.values(importer.cells())) {
    target = target.set(cell);
  }
  const currentSettings = immutableValue(current.get_one({ type: "settings" }));
  target = target.set({
    type: "settings",
    kernel: importer.kernel() ?? null,
    metadata: importer.metadata() ?? null,
    trust: currentSettings?.trust,
  });
  importer.close();
  return target;
}

function notebookCells(doc: DBDocument): any[] {
  const cells: any[] = [];
  doc.get({ type: "cell" })?.forEach((cell) => {
    cells.push(immutableValue(cell));
  });
  return cells;
}

// The patch to commit for a save, and the documents it is made from.
//
// The request says what changed relative to the file.  Its changes are applied
// to the live history, so that edits there that aren't in the file yet stay.
// That is only right if the history has what is in the file: one that is empty
// (a file never opened in the notebook editor) or older than the file (changed
// in a terminal, by git, ...) is first brought to the content of the file, in
// the same patch.  Otherwise what the save doesn't change would be missing, and
// the file would then be written without it.
function notebookPatch(
  current: DBDocument,
  request: NotebookJournalSaveRequest,
  baseNotebook: any,
  notebook: any,
  authority: NotebookAuthority = "history",
): { patch: DbPatch; next: DBDocument; target: DBDocument } {
  const sourceUpdates = request.cell_patches.map(({ cell_id, patch }) => ({
    type: "cell",
    id: cell_id,
    input: patch,
  }));
  const sourcePatch: DbPatch = sourceUpdates.length ? [1, sourceUpdates] : [];
  const base = notebookTarget(current, baseNotebook);
  const fromFile =
    authority == "disk" || notebookCells(current).length == 0
      ? current.make_patch(base)
      : [];
  const withSources = base.apply_patch(sourcePatch);
  const target = notebookTarget(withSources, notebook);
  const patch = [
    ...fromFile,
    ...sourcePatch,
    ...withSources.make_patch(target),
  ] as DbPatch;
  return { patch, next: current.apply_patch(patch), target };
}

function outputText(output: any): string {
  return Object.keys(output ?? {})
    .sort((a, b) => Number(a) - Number(b))
    .map((n) => `${output[n]?.text ?? output[n]?.data?.["text/plain"] ?? ""}`)
    .join("");
}

// Refuses a save after which a cell would be without the text or the output it
// has in the saved notebook.  If it can't be told whether the file or the live
// history is newer (exact), these must be the same as in the saved notebook.
function assertNothingLost({
  path,
  next,
  target,
  exact,
}: {
  path: string;
  next: DBDocument;
  target: DBDocument;
  exact: boolean;
}): void {
  const cells = new Map(notebookCells(next).map((cell) => [cell.id, cell]));
  for (const wanted of notebookCells(target)) {
    const cell = cells.get(wanted.id);
    const input = `${wanted.input ?? ""}`;
    const hasOutput = Object.keys(wanted.output ?? {}).length > 0;
    const lost =
      cell == null ||
      (input !== "" && !cell.input) ||
      (hasOutput && Object.keys(cell.output ?? {}).length == 0);
    const differs =
      exact &&
      !lost &&
      // (the file has pasted images as attachments, the history as links)
      ((!input.includes("attachment:") && input !== `${cell.input ?? ""}`) ||
        // (the history has the rest of a long output elsewhere)
        (!cell.more_output &&
          outputText(wanted.output) !== outputText(cell.output)));
    if (lost || differs) {
      throw Object.assign(
        new Error(
          `"${path}" was not saved: its file and its edit history in CoCalc differ, and saving would lose the content of a cell. Open it in the notebook editor, which brings the two together, then edit it again`,
        ),
        { code: "NOTEBOOK_HISTORY_DIFFERS" },
      );
    }
  }
}

export const __test__ = {
  notebookContents: jupyterNotebookContents,
  notebookPatch,
  sha256,
};

export async function initProjectEditJournalService(client: Client) {
  const syncClient = new SyncClient(client);
  const documents = new TTL<string, CachedDocument>({
    ttl: DOCUMENT_TTL_MS,
    max: 256,
    dispose: ({ doc }) => {
      void doc.close();
    },
  });
  const opening = new Map<string, Promise<CachedDocument>>();
  const queues = new Map<string, Promise<void>>();

  const withDocumentLock = async <T>(key: string, fn: () => Promise<T>) => {
    const previous = queues.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const queued = previous.then(() => current);
    queues.set(key, queued);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (queues.get(key) === queued) queues.delete(key);
    }
  };

  const openDocument = async ({
    account_id,
    project_id,
    path,
    kind,
  }: {
    account_id: string;
    project_id: string;
    path: string;
    kind: "text" | "notebook";
  }): Promise<CachedDocument> => {
    const key = `${account_id}:${project_id}:${kind}:${path}`;
    const cached = documents.get(key);
    if (cached && !cached.doc.isClosed()) return cached;
    const pending = opening.get(key);
    if (pending) return await pending;
    const promise = (async () => {
      const filesystem = fsClient({
        client,
        subject: fsSubject({ project_id }),
      });
      const common = {
        project_id,
        client: syncClient,
        fs: filesystem,
        persistent: true,
        noBackendFsWatch: true,
        trustedAccountId: account_id,
      } as const;
      const doc: JournalDocument =
        kind === "text"
          ? new SyncString({ ...common, path })
          : new SyncDB({
              ...common,
              ...SYNCDB_OPTIONS,
              cursors: false,
              path: syncdbPath(path),
            });
      await doc.wait_until_ready();
      await doc.reconcileTrustedDisk();
      const opened = { doc, filesystem };
      documents.set(key, opened);
      opening.delete(key);
      return opened;
    })().catch((err) => {
      opening.delete(key);
      throw err;
    });
    opening.set(key, promise);
    return await promise;
  };

  // A file changed outside CoCalc (in a terminal, by git, ...) gets into the
  // live history by the reconciliation of the file server; wait until it is in
  // this document.  A patch applied to the older text would write that text
  // over the file.
  const waitForDiskChange = async ({
    sync,
    filesystem,
    path,
    disk,
  }: {
    sync: SyncString;
    filesystem: CachedDocument["filesystem"];
    path: string;
    disk: string;
  }) => {
    if (sync.to_str() === disk) return;
    const modified = await diskModifiedMs(filesystem, path);
    // edits newer than the file: they are only not saved yet
    const historyIsNewer = () =>
      sync.to_str() === disk ||
      (sync.versions().length > 0 &&
        modified != null &&
        lastEditMs(sync) >= modified);
    if (historyIsNewer()) return;
    await sync.reconcileTrustedDisk();
    const start = Date.now();
    while (!historyIsNewer()) {
      if (Date.now() - start > DISK_CHANGE_WAIT_MS) {
        throw new Error(
          `"${path}" was not saved: it was changed outside CoCalc, and that change is not in its edit history yet; try again`,
        );
      }
      await delay(50);
    }
  };

  const notebookSaves = async (
    project_id: string,
    path: string,
  ): Promise<IpynbSave[] | undefined> => {
    const saves = runtimeIpynbSaves({
      client,
      project_id,
      notebook_path: posix.relative(
        DEFAULT_PROJECT_RUNTIME_HOME,
        posix.resolve(DEFAULT_PROJECT_RUNTIME_HOME, path),
      ),
    });
    try {
      return await saves.saves();
    } finally {
      await saves.close();
    }
  };

  const identity = (context: ServiceContext) => {
    const value = parseEditJournalSubject(context.subject);
    assertCollaborator(value);
    return value;
  };

  const saveText = async function (
    this: ServiceContext,
    request: TextJournalSaveRequest,
  ): Promise<EditJournalSaveResponse> {
    requireBatch(request);
    requireSha256(request.base_sha256);
    const path = requirePath(request.path);
    assertPatchSize(request.patch);
    const ids = identity(this);
    const lockKey = `${ids.project_id}:${path}`;
    return await withDocumentLock(lockKey, async () => {
      const { doc, filesystem } = await openDocument({
        ...ids,
        path,
        kind: "text",
      });
      const sync = doc as SyncString;
      const disk = asText(await filesystem.readFile(path, "utf8"));
      await waitForDiskChange({ sync, filesystem, path, disk });
      const duplicate = sync.hasEditJournalCommit({
        journalId: request.journal_id,
        sequence: request.sequence,
      });
      if (!duplicate && sha256(disk) !== request.base_sha256) {
        throw Object.assign(new Error("file changed on the server"), {
          code: "ETAG_MISMATCH",
        });
      }
      const env = duplicate
        ? undefined
        : await sync.commitExactPatch(request.patch, {
            meta: journalMeta(request),
          });
      const contents = sync.to_str();
      if (
        duplicate &&
        sha256(disk) !== request.base_sha256 &&
        disk !== contents
      ) {
        throw Object.assign(
          new Error("file changed after the journal commit"),
          { code: "ETAG_MISMATCH" },
        );
      }
      if (disk !== contents) {
        await filesystem.writeFileIfUnchanged(path, contents, disk, true);
      }
      return {
        committed: env != null,
        contents,
        sha256: sha256(contents),
        time: env?.time,
      };
    });
  };

  const saveNotebook = async function (
    this: ServiceContext,
    request: NotebookJournalSaveRequest,
  ): Promise<EditJournalSaveResponse> {
    requireBatch(request);
    requireSha256(request.base_sha256);
    const path = requirePath(request.path);
    if (!path.endsWith(".ipynb")) {
      throw new Error("notebook edit journal paths must end with .ipynb");
    }
    if (Buffer.byteLength(request.contents, "utf8") > MAX_NOTEBOOK_BYTES) {
      throw new Error("notebook is too large for the edit journal");
    }
    assertPatchSize(request.cell_patches, MAX_NOTEBOOK_PATCH_BYTES);
    for (const change of request.cell_patches) {
      if (!change.cell_id) throw new Error("cell_id must be nonempty");
      assertPatchSize(change.patch);
    }
    const notebook = JSON.parse(request.contents);
    const ids = identity(this);
    const lockKey = `${ids.project_id}:${path}`;
    return await withDocumentLock(lockKey, async () => {
      const { doc, filesystem } = await openDocument({
        ...ids,
        path,
        kind: "notebook",
      });
      const sync = doc as SyncDB;
      const disk = asText(await filesystem.readFile(path, "utf8"));
      const duplicate = sync.hasEditJournalCommit({
        journalId: request.journal_id,
        sequence: request.sequence,
      });
      const diskHash = sha256(disk);
      const requestedHash = sha256(request.contents);
      if (
        !duplicate &&
        diskHash !== request.base_sha256 &&
        diskHash !== requestedHash
      ) {
        throw Object.assign(new Error("notebook changed on the server"), {
          code: "ETAG_MISMATCH",
        });
      }
      let env: Awaited<ReturnType<SyncDB["commitExactPatch"]>>;
      if (!duplicate) {
        const saves = await notebookSaves(ids.project_id, path);
        const modified = await diskModifiedMs(filesystem, path);
        // no waiting from here to the commit: this is about the document as
        // it is now
        const authority = notebookAuthority({
          diskSha1: sha1(disk),
          saves,
          diskModifiedMs: modified,
          lastEditMs: lastEditMs(sync),
        });
        const { patch, next, target } = notebookPatch(
          sync.get_doc() as DBDocument,
          request,
          JSON.parse(disk),
          notebook,
          authority,
        );
        assertNothingLost({
          path,
          next,
          target,
          exact: authority != "history",
        });
        env = await sync.commitExactPatch(patch, {
          meta: journalMeta(request),
        });
      }
      const contents = jupyterNotebookContents(
        sync.get_doc() as DBDocument,
        notebook,
      );
      if (duplicate && diskHash !== request.base_sha256 && disk !== contents) {
        throw Object.assign(
          new Error("notebook changed after the journal commit"),
          { code: "ETAG_MISMATCH" },
        );
      }
      if (disk !== contents) {
        await filesystem.writeFileIfUnchanged(path, contents, disk, true);
      }
      return {
        committed: env != null,
        contents,
        sha256: sha256(contents),
        time: env?.time,
      };
    });
  };

  logger.debug("starting project edit journal service", {
    subject: PROJECT_EDIT_JOURNAL_SUBJECT,
  });
  const service = await client.service(PROJECT_EDIT_JOURNAL_SUBJECT, {
    saveText,
    saveNotebook,
  });
  return {
    close: async () => {
      await service.close();
      for (const { doc } of documents.values()) {
        await doc.close();
      }
      documents.clear();
      syncClient.close();
    },
  };
}
