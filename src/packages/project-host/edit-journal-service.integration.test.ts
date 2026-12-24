/*
 * This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 * License: MS-RSL - see LICENSE.md for details
 */

/*
A save through the edit journal while somebody else edits the same file: both
edits must be in the live history and in the file afterwards.

Real persist and file servers, and the service's own handlers.
*/

import { createHash } from "node:crypto";
import {
  before,
  after,
  uuid,
  connect,
  server,
  once,
  wait,
  delay,
} from "@cocalc/backend/conat/test/sync-doc/setup";
import { editJournalSubject } from "@cocalc/conat/project/edit-journal";
import { make_patch } from "@cocalc/util/dmp";
import { syncdbPath } from "@cocalc/util/jupyter/names";
import { initProjectEditJournalService } from "./edit-journal-service";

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

// the service's own documents, and which were reconciled with the disk
const mockDocuments: any[] = [];
const mockReconciled: any[] = [];
const mockTrack = (doc: any) => {
  mockDocuments.push(doc);
  const { reconcileTrustedDisk } = doc;
  doc.reconcileTrustedDisk = async () => {
    mockReconciled.push(doc);
    await reconcileTrustedDisk();
  };
};
jest.mock("@cocalc/sync/editor/string/sync", () => {
  const actual = jest.requireActual("@cocalc/sync/editor/string/sync");
  return {
    ...actual,
    SyncString: class extends actual.SyncString {
      constructor(opts: any) {
        super(opts);
        if (opts.trustedAccountId) mockTrack(this);
      }
    },
  };
});

jest.mock("@cocalc/sync/editor/db", () => {
  const actual = jest.requireActual("@cocalc/sync/editor/db");
  return {
    ...actual,
    SyncDB: class extends actual.SyncDB {
      constructor(opts: any) {
        super(opts);
        if (opts.trustedAccountId) mockTrack(this);
      }
    },
  };
});

const mockAccounts = [
  "00000000-1000-4000-8000-000000000001",
  "00000000-1000-4000-8000-000000000002",
];
jest.mock("@cocalc/lite/hub/sqlite/database", () => ({
  getRow: () => ({
    users: Object.fromEntries(
      mockAccounts.map((account_id) => [account_id, { group: "owner" }]),
    ),
  }),
}));

jest.setTimeout(60_000);

const sha256 = (text: string) =>
  createHash("sha256").update(text).digest("hex");

let client: any;
let handlers: any;
let service: { close(): Promise<void> };

beforeAll(async () => {
  await before();
  mockFs.service = server.service;
  client = connect();
  client.service = async (_subject: string, impl: any) => {
    handlers = impl;
    return { close: async () => {} };
  };
  service = await initProjectEditJournalService(client);
});
afterAll(async () => {
  await service?.close();
  await after();
});

// The handlers for a user of a new project.
function project() {
  const project_id = uuid();
  const fs: any = client.fs({ project_id, service: server.service });
  const context = (user: number) => ({
    subject: editJournalSubject({
      account_id: mockAccounts[user],
      project_id,
    }),
  });
  const read = async (path: string) => `${await fs.readFile(path, "utf8")}`;
  return { project_id, fs, context, read };
}

describe("saving a text file while somebody types in it", () => {
  const FILE = "notes.txt";
  const LINES = Array.from({ length: 20 }, (_, i) => `line ${i}`);

  it("keeps both edits, in the history and in the file", async () => {
    const { project_id, fs, context, read } = project();
    await fs.writeFile(FILE, LINES.join("\n"));
    const options = {
      project_id,
      service: server.service,
      path: FILE,
      noSaveToDisk: true,
      noAutosave: true,
      noBackendFsWatch: true,
      firstReadLockTimeout: 1,
    };
    const save = async (n: number) => {
      const base = await read(FILE);
      const lines = base.split("\n");
      lines[15] = `saved ${n}`;
      await handlers.saveText.call(context(0), {
        path: FILE,
        base_sha256: sha256(base),
        journal_id: "j",
        sequence: n,
        patch: make_patch(base, lines.join("\n")),
      });
    };
    await save(0);
    const open = async () => {
      // a connection of its own: documents of one client share their history
      const doc: any = (connect() as any).sync.string(options);
      await once(doc, "ready");
      return doc;
    };
    const live = await open();
    try {
      for (let n = 1; n <= 30; n++) {
        await wait({
          until: () => live.to_str().includes(`saved ${n - 1}`),
        });
        // at about the same moment: from before the save is made until after
        const saving = save(n);
        await delay(n % 10);
        const lines = live.to_str().split("\n");
        lines[3] = `typed ${n}`;
        live.from_str(lines.join("\n"));
        live.commit();
        await Promise.all([saving, live.save()]);
      }
      // the last typed edit may still be on its way at the last save
      await wait({ until: () => live.to_str().includes("saved 30") });
      await delay(100);
      await save(31);
      const expected = LINES.map((line, i) =>
        i == 3 ? "typed 30" : i == 15 ? "saved 31" : line,
      ).join("\n");
      await wait({ until: () => live.to_str() === expected });
      expect(await read(FILE)).toBe(expected);
      const reader = await open();
      expect(reader.to_str()).toBe(expected);
      // some saves were made without knowing of the typed edit
      expect(
        reader
          .requirePatchflowSession()
          .history()
          .filter(({ parents }) => parents.length > 1).length,
      ).toBeGreaterThan(0);
      await reader.close();
    } finally {
      await live.close();
    }
  });
});

describe("a save that fails in the edit history", () => {
  it("writes nothing to the file, also when it is repeated", async () => {
    const { fs, context, read } = project();
    const FILE = "a.txt";
    const old = "one\ntwo\nthree\n";
    await fs.writeFile(FILE, old);
    const save = async () =>
      await handlers.saveText.call(context(0), {
        path: FILE,
        base_sha256: sha256(old),
        journal_id: "j",
        sequence: 1,
        patch: make_patch(old, old.replace("two", "two, edited")),
      });
    // the service opens the file, and refuses this one
    await expect(
      handlers.saveText.call(context(0), {
        path: FILE,
        base_sha256: sha256("other"),
        journal_id: "j",
        sequence: 0,
        patch: make_patch("other", "text"),
      }),
    ).rejects.toMatchObject({ code: "ETAG_MISMATCH" });
    const doc = mockDocuments.at(-1);
    const session = doc.requirePatchflowSession();
    const { commit } = session;
    const { makePatch } = doc.patchflowCodec;
    session.commit = (next: any, opts: any) => {
      doc.patchflowCodec.makePatch = () => make_patch("", "wrong");
      return commit.call(session, next, opts);
    };
    try {
      await expect(save()).rejects.toThrow(
        /^Not saved. Your change is only on this page/,
      );
    } finally {
      session.commit = commit;
      doc.patchflowCodec.makePatch = makePatch;
    }
    expect(await read(FILE)).toBe(old);
    // the light editor repeats a save that failed, with the same number
    await expect(save()).rejects.toThrow(/^Not saved. An earlier attempt/);
    expect(await read(FILE)).toBe(old);
  });
});

describe("the file of the edit history", () => {
  it("is reconciled with the history for a text file, not for a notebook", async () => {
    const { fs, context } = project();
    const save = { journal_id: "j", sequence: 0 };
    const text = "one\n";
    await fs.writeFile("a.txt", text);
    await handlers.saveText.call(context(0), {
      ...save,
      path: "a.txt",
      base_sha256: sha256(text),
      patch: make_patch(text, "one\ntwo\n"),
    });
    const textDocument = mockDocuments.at(-1);

    const cell = { cell_type: "raw", id: "c0", metadata: {}, source: "one" };
    const notebook = {
      cells: [cell],
      metadata: {},
      nbformat: 4,
      nbformat_minor: 5,
    };
    const base = JSON.stringify(notebook);
    await fs.writeFile("a.ipynb", base);
    // left over from an older version
    const old = '{"type":"cell","id":"old","input":"old"}';
    await fs.mkdir(
      syncdbPath("a.ipynb").split("/").slice(0, -1).join("/") || ".",
      {
        recursive: true,
      },
    );
    await fs.writeFile(syncdbPath("a.ipynb"), old);
    await handlers.saveNotebook.call(context(0), {
      ...save,
      path: "a.ipynb",
      base_sha256: sha256(base),
      contents: JSON.stringify({
        ...notebook,
        cells: [{ ...cell, source: "two" }],
      }),
      cell_patches: [],
    });
    const notebookDocument = mockDocuments.at(-1);

    expect(notebookDocument).not.toBe(textDocument);
    expect(mockReconciled).toContain(textDocument);
    expect(mockReconciled).not.toContain(notebookDocument);
    expect(notebookDocument.get({ type: "cell" }).size).toBe(1);
    expect(`${await fs.readFile(syncdbPath("a.ipynb"), "utf8")}`).toBe(old);
  });
});
