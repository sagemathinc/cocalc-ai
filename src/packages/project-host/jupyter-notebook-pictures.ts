/*
 * This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 * License: MS-RSL - see LICENSE.md for details
 */

/*
The pictures, PDFs and framed HTML in a notebook's outputs.

A notebook's live history has only the sha1 of each of these; the bytes are in
the notebook's own blob store (blobifyOutputData).  An .ipynb file must have
the bytes, so they are looked up here before the history is saved to a file.
*/

import { join } from "node:path/posix";
import { sha1 } from "@cocalc/backend/sha1";
import type { Client } from "@cocalc/conat/core/client";
import { akv } from "@cocalc/conat/sync/akv";
import type { BlobStore } from "@cocalc/jupyter/ipynb/export-to-ipynb";
import { outputBlobBytes } from "@cocalc/jupyter/util/blobify-output";
import { isJupyterBase64MimeType } from "@cocalc/jupyter/util/misc";
import type { DBDocument } from "@cocalc/sync/editor/db/doc";
import { isSha1 } from "@cocalc/util/misc";
import { DEFAULT_PROJECT_RUNTIME_HOME } from "@cocalc/util/project-runtime";

const MB = 1024 * 1024;

// This process serves all projects of its host, and a notebook is in its
// memory several times over while it is saved (the file, the pictures, their
// base64, the JSON).  So a notebook whose pictures are together over this
// (decoded) is refused, never saved without them for this reason.
export const MAX_NOTEBOOK_PICTURES_BYTES = 32 * MB;
// A file over this is read only by the notebook that has the room (see
// notebookRoom), pictures or not.
export const LARGE_NOTEBOOK_BYTES = 8 * MB;
const ROOM_WAIT_MS = 5 * 60_000;

export class NotebookPicturesTooLarge extends Error {
  code = "E2BIG";
  constructor(notebook_path: string, pictureBytes: number, fileBytes: number) {
    const mb = (bytes: number) => `${(bytes / MB).toFixed(1)} MB`;
    super(
      `"${notebook_path}" can't be saved with its newest edits: the pictures in its outputs have at least ${mb(
        pictureBytes,
      )}, over the limit of ${mb(
        MAX_NOTEBOOK_PICTURES_BYTES,
      )} (its file has ${mb(
        fileBytes,
      )} and was left as it is). Clear the outputs with the largest pictures and try again; in a course, the Collect button in the student's own row copies the saved file as it is`,
    );
    this.name = "NotebookPicturesTooLarge";
  }
}

let roomTaken = false;
const roomWaiters: Array<() => void> = [];

function releaseRoom() {
  const next = roomWaiters.shift();
  // handed over directly, so that nobody else gets in between
  if (next) next();
  else roomTaken = false;
}

// The room on this host for a notebook that needs much memory: only one at a
// time has it, whatever project it is in, since a whole class (or several) may
// be collected at once.
export interface NotebookRoom {
  // waits for the room; nothing if this has it already
  take(): Promise<void>;
  release(): void;
}

export function notebookRoom(
  notebook_path: string,
  waitMs = ROOM_WAIT_MS,
): NotebookRoom {
  let mine = false;
  return {
    take: async () => {
      if (mine) return;
      if (roomTaken) {
        await new Promise<void>((resolve, reject) => {
          const enter = () => {
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(() => {
            roomWaiters.splice(roomWaiters.indexOf(enter), 1);
            reject(
              Object.assign(
                new Error(
                  `"${notebook_path}" was not saved: this host is busy saving other notebooks; try again later`,
                ),
                { code: "EBUSY" },
              ),
            );
          }, waitMs);
          roomWaiters.push(enter);
        });
      }
      roomTaken = true;
      mine = true;
    },
    release: () => {
      if (!mine) return;
      mine = false;
      releaseRoom();
    },
  };
}

export interface NotebookPictureStore {
  // undefined if it isn't there; throws if that can't be told
  get(sha1: string): Promise<Uint8Array | undefined>;
  close(): void;
}

// The blob store of a notebook, under the name its editors use
// (blobStoreOptions in jupyter/redux/actions.ts).
export function notebookPictureStore({
  client,
  project_id,
  notebook_path,
}: {
  client: Client;
  project_id: string;
  // relative to the project's home, or absolute inside the project
  notebook_path: string;
}): NotebookPictureStore {
  let store: ReturnType<typeof akv<Uint8Array>> | undefined;
  return {
    get: async (hash) => {
      store ??= akv<Uint8Array>({
        name: join(
          "jupyter",
          notebook_path.startsWith("/")
            ? notebook_path
            : join(DEFAULT_PROJECT_RUNTIME_HOME, notebook_path),
        ),
        project_id,
        client,
      });
      return await store.get(hash);
    },
    close: () => {
      store?.close();
      store = undefined;
    },
  };
}

function isPictureType(type: string): boolean {
  // the types export_to_ipynb looks up
  return (
    type.startsWith("image/") || type === "application/pdf" || type === "iframe"
  );
}

// The sha1's in the outputs of a notebook's live history, and how often each is
// there: the .ipynb file has the bytes every time.
function pictureReferences(doc: DBDocument): Map<string, number> {
  const refs = new Map<string, number>();
  doc.get({ type: "cell" })?.forEach((value: any) => {
    const cell = value?.toJS instanceof Function ? value.toJS() : value;
    for (const message of Object.values<any>(cell?.output ?? {})) {
      for (const [type, data] of Object.entries<any>(message?.data ?? {})) {
        if (isPictureType(type) && typeof data === "string" && isSha1(data)) {
          refs.set(data, (refs.get(data) ?? 0) + 1);
        }
      }
    }
  });
  return refs;
}

// The pictures that are in an .ipynb file itself, by their sha1.  add is told
// of each and its size before it is kept; skip says of a size whether it is too
// large to even decode.
function picturesInFile(
  ipynb: any,
  wanted: Map<string, number>,
  {
    skip,
    add,
  }: {
    skip: (bytes: number) => boolean;
    add: (hash: string, bytes: number) => void;
  },
) {
  const found = new Map<string, Uint8Array>();
  if (!Array.isArray(ipynb?.cells)) return found;
  for (const cell of ipynb.cells) {
    if (!Array.isArray(cell?.outputs)) continue;
    for (const output of cell.outputs) {
      for (const [type, value] of Object.entries<any>(output?.data ?? {})) {
        if (type !== "text/html" && !isPictureType(type)) continue;
        const text = Array.isArray(value) ? value.join("") : value;
        if (typeof text !== "string") continue;
        if (
          skip(
            Buffer.byteLength(
              text,
              isJupyterBase64MimeType(type) ? "base64" : "utf8",
            ),
          )
        ) {
          continue;
        }
        const bytes = outputBlobBytes(text, type);
        const hash = sha1(bytes);
        if (!wanted.has(hash) || found.has(hash)) continue;
        add(hash, bytes.length);
        found.set(hash, bytes);
      }
    }
  }
  return found;
}

// The pictures of a notebook's live history, for export_to_ipynb: those that
// are in the file on disk from there, the others from the blob store.
// "missing" are those in neither place: they can't be saved to any file.
// Throws NotebookPicturesTooLarge at MAX_NOTEBOOK_PICTURES_BYTES.
export async function loadNotebookPictures({
  doc,
  onDisk,
  fileBytes,
  notebook_path,
  store,
  room,
}: {
  doc: DBDocument;
  // the parsed .ipynb file as it is now
  onDisk: any;
  // the size of that file, to name it in an error
  fileBytes: number;
  notebook_path: string;
  store?: NotebookPictureStore;
  // taken before any picture is loaded; the caller releases it
  // when it is done with the notebook
  room?: NotebookRoom;
}): Promise<{ blob_store: BlobStore; missing: string[] }> {
  const wanted = pictureReferences(doc);
  let pictureBytes = 0;
  const tooLarge = (bytes: number) =>
    new NotebookPicturesTooLarge(notebook_path, bytes, fileBytes);
  // A picture is loaded once, but counts as often as it is in the outputs.
  const add = (hash: string, bytes: number) => {
    pictureBytes += bytes * (wanted.get(hash) ?? 1);
    if (pictureBytes > MAX_NOTEBOOK_PICTURES_BYTES) {
      throw tooLarge(pictureBytes);
    }
  };
  // The largest picture in the file that is over the limit by itself.  Maybe
  // the history doesn't have it anymore: then it doesn't matter.
  let skipped = 0;
  const skip = (bytes: number) => {
    if (bytes <= MAX_NOTEBOOK_PICTURES_BYTES) return false;
    skipped = Math.max(skipped, bytes);
    return true;
  };
  if (wanted.size) await room?.take();
  const found = wanted.size
    ? picturesInFile(onDisk, wanted, { skip, add })
    : new Map<string, Uint8Array>();
  const missing: string[] = [];
  for (const hash of wanted.keys()) {
    if (found.has(hash)) continue;
    // The store can't tell a size without sending the bytes, so they are
    // counted one picture at a time.
    const bytes = await store?.get(hash);
    // (users of the project can put anything there)
    if (!(bytes instanceof Uint8Array)) {
      missing.push(hash);
      continue;
    }
    add(hash, bytes.byteLength);
    found.set(hash, bytes);
  }
  if (missing.length && skipped) {
    // it may well be the one in the file that was skipped
    throw tooLarge(skipped);
  }
  const text = (hash: string, encoding: "base64" | "utf8") => {
    const bytes = found.get(hash);
    return bytes == null
      ? undefined
      : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString(
          encoding,
        );
  };
  return {
    blob_store: {
      getBase64: (hash) => text(hash, "base64"),
      getString: (hash) => text(hash, "utf8"),
    },
    missing,
  };
}
