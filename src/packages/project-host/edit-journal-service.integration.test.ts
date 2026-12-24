/*
 * This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 * License: MS-RSL - see LICENSE.md for details
 */

/*
A notebook refused for the size of its pictures must be refused before its
edits are committed: every retry would be refused too, with the edits in the
live history but never in the file.

Real persist and file servers, and the service's own handler.
*/

import { createHash } from "node:crypto";
import {
  before,
  after,
  uuid,
  connect,
  server,
  once,
} from "@cocalc/backend/conat/test/sync-doc/setup";
import { editJournalSubject } from "@cocalc/conat/project/edit-journal";
import { syncdbPath } from "@cocalc/util/jupyter/names";
import { DEFAULT_PROJECT_RUNTIME_HOME } from "@cocalc/util/project-runtime";
import { initProjectEditJournalService } from "./edit-journal-service";
import { MAX_NOTEBOOK_PICTURES_BYTES } from "./jupyter-notebook-pictures";

const mockFs: { service?: string } = {};
jest.mock("@cocalc/conat/files/fs", () => {
  const actual = jest.requireActual("@cocalc/conat/files/fs");
  return {
    ...actual,
    // the test's own file server
    fsSubject: (opts: any) =>
      actual.fsSubject({ service: mockFs.service, ...opts }),
  };
});

jest.mock("@cocalc/lite/hub/sqlite/database", () => ({
  getRow: () => ({ users: { [mockAccountId]: { group: "owner" } } }),
}));
const mockAccountId = "00000000-1000-4000-8000-000000000001";

beforeAll(before);
afterAll(after);
jest.setTimeout(60_000);

const PATH = "a.ipynb";
const PICTURE_SHA1 = "a".repeat(40);
const sha256 = (text: string) =>
  createHash("sha256").update(text).digest("hex");

function ipynb(source: string): string {
  return JSON.stringify({
    cells: [
      {
        cell_type: "code",
        id: "c1",
        metadata: {},
        execution_count: 1,
        outputs: [
          {
            output_type: "display_data",
            data: { "image/png": PICTURE_SHA1 },
            metadata: {},
          },
        ],
        source: [source],
      },
    ],
    metadata: { kernelspec: { name: "python3", display_name: "Python 3" } },
    nbformat: 4,
    nbformat_minor: 5,
  });
}

it("commits nothing of a notebook whose pictures are too large", async () => {
  mockFs.service = server.service;
  const client: any = connect();
  let handlers: any;
  client.service = async (_subject: string, impl: any) => {
    handlers = impl;
    return { close: async () => {} };
  };
  const project_id = uuid();
  const fs: any = client.fs({ project_id, service: server.service });
  const old = ipynb("old");
  await fs.writeFile(PATH, old);
  // its live history, as its editors left it
  const live: any = client.sync.db({
    project_id,
    service: server.service,
    path: syncdbPath(PATH),
    primary_keys: ["type", "id"],
    string_cols: ["input"],
    noSaveToDisk: true,
    noBackendFsWatch: true,
    firstReadLockTimeout: 1,
  });
  await once(live, "ready");
  live.set({ type: "settings", kernel: "python3" });
  live.set({
    type: "cell",
    id: "c1",
    pos: 0,
    cell_type: "code",
    input: "old",
    exec_count: 1,
    output: { 0: { data: { "image/png": PICTURE_SHA1 } } },
  });
  live.commit();
  await live.save();
  await live.close();
  const blobs = client.sync.akv({
    name: `jupyter${DEFAULT_PROJECT_RUNTIME_HOME}/${PATH}`,
    project_id,
  });
  await blobs.set(PICTURE_SHA1, Buffer.alloc(MAX_NOTEBOOK_PICTURES_BYTES + 1));

  const service = await initProjectEditJournalService(client);
  const context = {
    subject: editJournalSubject({ account_id: mockAccountId, project_id }),
  };
  const save = async () =>
    await handlers.saveNotebook.call(context, {
      path: PATH,
      base_sha256: sha256(old),
      journal_id: "j",
      sequence: 0,
      contents: ipynb("new"),
      cell_patches: [],
    });
  try {
    await expect(save()).rejects.toMatchObject({ code: "E2BIG" });
    // a retry is refused as well: with the edits committed it would be a
    // "duplicate"
    await expect(save()).rejects.toMatchObject({ code: "E2BIG" });
    expect(`${await fs.readFile(PATH, "utf8")}`).toBe(old);

    // with a small picture the same request is saved, and is new
    await blobs.set(PICTURE_SHA1, Buffer.from("small"));
    expect(await save()).toMatchObject({ committed: true });
    const text = `${await fs.readFile(PATH, "utf8")}`;
    expect(text).toContain("new");
    expect(text).toContain(Buffer.from("small").toString("base64"));
  } finally {
    blobs.close();
    await service.close();
  }
});
