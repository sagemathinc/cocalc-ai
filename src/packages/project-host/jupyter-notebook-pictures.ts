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
import type { Client } from "@cocalc/conat/core/client";
import { akv } from "@cocalc/conat/sync/akv";
import type { BlobStore } from "@cocalc/jupyter/ipynb/export-to-ipynb";
import { outputBlobBytes } from "@cocalc/jupyter/util/blobify-output";
import type { DBDocument } from "@cocalc/sync/editor/db/doc";
import { isSha1, sha1 } from "@cocalc/util/misc";
import { DEFAULT_PROJECT_RUNTIME_HOME } from "@cocalc/util/project-runtime";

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

// The sha1's in the outputs of a notebook's live history.
export function pictureReferences(doc: DBDocument): Set<string> {
  const refs = new Set<string>();
  doc.get({ type: "cell" })?.forEach((value: any) => {
    const cell = value?.toJS instanceof Function ? value.toJS() : value;
    for (const message of Object.values<any>(cell?.output ?? {})) {
      for (const [type, data] of Object.entries<any>(message?.data ?? {})) {
        if (isPictureType(type) && typeof data === "string" && isSha1(data)) {
          refs.add(data);
        }
      }
    }
  });
  return refs;
}

// The pictures that are in an .ipynb file itself, by their sha1.
function picturesInFile(ipynb: any, wanted: Set<string>) {
  const found = new Map<string, Uint8Array>();
  if (!Array.isArray(ipynb?.cells)) return found;
  for (const cell of ipynb.cells) {
    if (!Array.isArray(cell?.outputs)) continue;
    for (const output of cell.outputs) {
      for (const [type, value] of Object.entries<any>(output?.data ?? {})) {
        if (type !== "text/html" && !isPictureType(type)) continue;
        const text = Array.isArray(value) ? value.join("") : value;
        if (typeof text !== "string") continue;
        const bytes = outputBlobBytes(text, type);
        const hash = sha1(bytes);
        if (wanted.has(hash)) found.set(hash, bytes);
      }
    }
  }
  return found;
}

// The pictures of a notebook's live history, for export_to_ipynb: those that
// are in the file on disk from there, the others from the blob store.
// "missing" are those in neither place: they can't be saved to any file.
export async function loadNotebookPictures({
  doc,
  onDisk,
  store,
}: {
  doc: DBDocument;
  // the parsed .ipynb file as it is now
  onDisk: any;
  store?: NotebookPictureStore;
}): Promise<{ blob_store: BlobStore; missing: string[] }> {
  const wanted = pictureReferences(doc);
  const found = wanted.size
    ? picturesInFile(onDisk, wanted)
    : new Map<string, Uint8Array>();
  const missing: string[] = [];
  for (const hash of wanted) {
    if (found.has(hash)) continue;
    const bytes = await store?.get(hash);
    if (bytes == null) {
      missing.push(hash);
    } else {
      found.set(hash, bytes);
    }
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
