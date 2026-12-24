/*
 * This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 * License: MS-RSL - see LICENSE.md for details
 */

/*
A save through the edit journal applies the changes to the live history of the
file and then writes the history to the file.  It must never write a file
without content that is only in the file: one never opened in CoCalc's editors
has an empty history, and one changed in a terminal an older history.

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
const HOUR = 3600_000;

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
  const writeAt = async (path: string, text: string, ms: number) => {
    await fs.writeFile(path, text);
    await fs.utimes(path, new Date(ms), new Date(ms));
  };
  return { project_id, fs, context, read, writeAt };
}

describe("saving a notebook", () => {
  const NOTEBOOK = "a.ipynb";
  const PNG = Buffer.from("made-up picture").toString("base64");

  // cell 1 has the output, cell 2 is a text cell, cell 3 is without output
  function ipynb(sources: string[], { ids = true, output = "4\n" } = {}): any {
    return {
      cells: sources.map((source, i) => ({
        cell_type: i == 1 ? "markdown" : "code",
        ...(ids ? { id: `c${i}` } : undefined),
        metadata: {},
        ...(i == 1
          ? undefined
          : {
              execution_count: i == 0 ? 7 : null,
              outputs:
                i == 0
                  ? [
                      { name: "stdout", output_type: "stream", text: [output] },
                      {
                        output_type: "display_data",
                        metadata: {},
                        data: {
                          "image/png": PNG,
                          "text/plain": ["<Figure>"],
                        },
                      },
                    ]
                  : [],
            }),
        source: [source],
      })),
      metadata: { kernelspec: { name: "python3", display_name: "Python 3" } },
      nbformat: 4,
      nbformat_minor: ids ? 5 : 4,
    };
  }

  const SOURCES = ["2 + 2", "some *text*", "last()"];
  const EDITED = ["2 + 2", "some *text*", "last()  # edited"];

  const sourcesOf = (text: string) =>
    JSON.parse(text).cells.map(({ source }) => source.join(""));
  function expectOutput(text: string, stdout = "4\n") {
    const { outputs, execution_count } = JSON.parse(text).cells[0];
    expect(execution_count).toBe(7);
    expect(outputs[0].text.join("")).toBe(stdout);
    expect(outputs[1].data["image/png"]).toBe(PNG);
  }

  // The request as the light editor makes it (saveCandidate and cloneNotebook
  // in essential-frontend/src/notebook-editor.tsx), for a changed last cell.
  function request({
    base,
    sources = EDITED,
    cellPatches = true,
    ids = true,
    output,
  }: {
    base: string;
    sources?: string[];
    cellPatches?: boolean;
    ids?: boolean;
    output?: string;
  }) {
    const notebook = ipynb(sources, { ids, output });
    for (const cell of notebook.cells) {
      cell.id ??= uuid();
      cell.source = cell.source.join("");
      if (cell.cell_type == "markdown") cell.outputs = undefined;
    }
    const old = sourcesOf(base);
    return {
      path: NOTEBOOK,
      base_sha256: sha256(base),
      journal_id: uuid(),
      sequence: 0,
      contents: `${JSON.stringify(notebook, null, 1)}\n`,
      cell_patches: cellPatches
        ? notebook.cells.flatMap(({ id, source }, i) =>
            source === old[i]
              ? []
              : [{ cell_id: id, patch: make_patch(old[i], source) }],
          )
        : [],
    };
  }

  async function openLive(project_id: string) {
    const live: any = client.sync.db({
      project_id,
      service: server.service,
      path: syncdbPath(NOTEBOOK),
      primary_keys: ["type", "id"],
      string_cols: ["input"],
      noSaveToDisk: true,
      noBackendFsWatch: true,
      firstReadLockTimeout: 1,
    });
    await once(live, "ready");
    return live;
  }

  // the live history as an editor made it
  async function history(project_id: string, sources: string[]) {
    const live = await openLive(project_id);
    live.set({ type: "settings", kernel: "python3" });
    sources.forEach((input, i) =>
      live.set({
        type: "cell",
        id: `c${i}`,
        pos: i,
        cell_type: i == 1 ? "markdown" : "code",
        input,
        ...(i == 0
          ? {
              exec_count: 7,
              output: {
                0: { name: "stdout", text: "4\n" },
                1: { data: { "image/png": PNG, "text/plain": "<Figure>" } },
              },
            }
          : undefined),
      }),
    );
    live.commit();
    await live.save();
    await live.close();
  }

  async function liveCells(project_id: string): Promise<any[]> {
    const live = await openLive(project_id);
    const cells = live.get({ type: "cell" }).toJS();
    await live.close();
    return cells;
  }

  for (const cellPatches of [true, false]) {
    it(`keeps all cells of a notebook without live history (${
      cellPatches ? "with" : "without"
    } cell patches)`, async () => {
      const { fs, context, read } = project();
      const base = JSON.stringify(ipynb(SOURCES));
      await fs.writeFile(NOTEBOOK, base);
      const result = await handlers.saveNotebook.call(
        context(0),
        request({ base, cellPatches }),
      );
      expect(result.committed).toBe(true);
      const text = await read(NOTEBOOK);
      expect(text).toBe(result.contents);
      expect(sourcesOf(text)).toEqual(EDITED);
      expectOutput(text);
    });
  }

  it("keeps all cells of a notebook whose file has no cell ids", async () => {
    const { project_id, fs, context, read } = project();
    const base = JSON.stringify(ipynb(SOURCES, { ids: false }));
    await fs.writeFile(NOTEBOOK, base);
    await handlers.saveNotebook.call(context(0), request({ base, ids: false }));
    const text = await read(NOTEBOOK);
    expect(sourcesOf(text)).toEqual(EDITED);
    expectOutput(text);
    expect((await liveCells(project_id)).length).toBe(3);
  });

  it("saves again and again, also right after a save", async () => {
    const { fs, context, read } = project();
    await fs.writeFile(NOTEBOOK, JSON.stringify(ipynb(SOURCES)));
    for (const last of ["one", "two", "three"]) {
      const sources = [SOURCES[0], SOURCES[1], last];
      await handlers.saveNotebook.call(
        context(0),
        request({ base: await read(NOTEBOOK), sources }),
      );
      const text = await read(NOTEBOOK);
      expect(sourcesOf(text)).toEqual(sources);
      expectOutput(text);
    }
  });

  it("keeps what was changed in the file well after the last live edit", async () => {
    const { project_id, context, read, writeAt } = project();
    await history(project_id, SOURCES);
    const outside = ["2 + 3", "changed in a terminal", "last()"];
    const base = JSON.stringify(ipynb(outside, { output: "5\n" }));
    await writeAt(NOTEBOOK, base, Date.now() + HOUR);
    const sources = [outside[0], outside[1], EDITED[2]];
    await handlers.saveNotebook.call(
      context(0),
      request({ base, sources, output: "5\n" }),
    );
    const text = await read(NOTEBOOK);
    expect(sourcesOf(text)).toEqual(sources);
    expectOutput(text, "5\n");
    expect((await liveCells(project_id)).length).toBe(3);
  });

  it.each([
    ["text", ["2 + 2", "changed in a terminal", "last()"], "4\n"],
    ["output", SOURCES, "5\n"],
  ])(
    "saves nothing if the file has other %s than the history, and which is newer can't be told",
    async (_, outside, output) => {
      const { project_id, fs, context, read } = project();
      await history(project_id, SOURCES);
      const base = JSON.stringify(ipynb(outside, { output }));
      await fs.writeFile(NOTEBOOK, base);
      const before = await liveCells(project_id);
      await expect(
        handlers.saveNotebook.call(
          context(0),
          request({
            base,
            sources: [outside[0], outside[1], EDITED[2]],
            output,
          }),
        ),
      ).rejects.toMatchObject({
        code: "NOTEBOOK_HISTORY_DIFFERS",
        message: expect.stringContaining(`"${NOTEBOOK}" was not saved`),
      });
      expect(await read(NOTEBOOK)).toBe(base);
      expect(await liveCells(project_id)).toEqual(before);
    },
  );

  it("saves a file that is the same as the history, though saved right after it", async () => {
    const { project_id, fs, context, read } = project();
    await history(project_id, SOURCES);
    const base = JSON.stringify(ipynb(SOURCES));
    await fs.writeFile(NOTEBOOK, base);
    await handlers.saveNotebook.call(context(0), request({ base }));
    const text = await read(NOTEBOOK);
    expect(sourcesOf(text)).toEqual(EDITED);
    expectOutput(text);
  });

  it("keeps live edits that aren't in the file yet", async () => {
    const { project_id, context, read, writeAt } = project();
    await history(project_id, ["2 + 2  # live", SOURCES[1], SOURCES[2]]);
    const base = JSON.stringify(ipynb(SOURCES));
    await writeAt(NOTEBOOK, base, Date.now() - HOUR);
    await handlers.saveNotebook.call(context(0), request({ base }));
    const text = await read(NOTEBOOK);
    expect(sourcesOf(text)).toEqual(["2 + 2  # live", SOURCES[1], EDITED[2]]);
    expectOutput(text);
  });

  it("has each cell once when two users save at the same moment", async () => {
    const { project_id, fs, context, read } = project();
    const base = JSON.stringify(ipynb(SOURCES, { ids: false }));
    await fs.writeFile(NOTEBOOK, base);
    const save = async (user: number, base: string, last: string) =>
      await handlers.saveNotebook.call(
        context(user),
        request({ base, ids: false, sources: [SOURCES[0], SOURCES[1], last] }),
      );
    const results = await Promise.allSettled([
      save(0, base, "first"),
      save(1, base, "second"),
    ]);
    // one is saved; the other one is told that the file changed
    expect(results.map(({ status }) => status).sort()).toEqual([
      "fulfilled",
      "rejected",
    ]);
    expect(
      (results.find(({ status }) => status == "rejected") as any).reason.code,
    ).toBe("ETAG_MISMATCH");
    expect((await liveCells(project_id)).length).toBe(3);
    // and then saves its edit with the file as it is now
    const again = await read(NOTEBOOK);
    const next = JSON.parse(again);
    next.cells[2].source = ["third"];
    await handlers.saveNotebook.call(context(1), {
      ...request({ base: again }),
      contents: JSON.stringify(next),
      cell_patches: [],
    });
    expect(sourcesOf(await read(NOTEBOOK))).toEqual([
      SOURCES[0],
      SOURCES[1],
      "third",
    ]);
    expect((await liveCells(project_id)).length).toBe(3);
  });
});

describe("saving a text file", () => {
  const FILE = "notes.txt";
  const LINES = Array.from({ length: 40 }, (_, i) => `line ${i}\n`);
  const change = (lines: string[], n: number, text: string) =>
    lines.map((line, i) => (i == n ? `${text}\n` : line));

  const request = (base: string, text: string) => ({
    path: FILE,
    base_sha256: sha256(base),
    journal_id: uuid(),
    sequence: 0,
    patch: make_patch(base, text),
  });

  it("keeps the rest of a file without live history", async () => {
    const { fs, context, read } = project();
    const base = LINES.join("");
    const text = change(LINES, 30, "edited").join("");
    await fs.writeFile(FILE, base);
    await handlers.saveText.call(context(0), request(base, text));
    expect(await read(FILE)).toBe(text);
  });

  it("keeps what was changed in a terminal between two saves", async () => {
    const { context, read, writeAt } = project();
    const base = LINES.join("");
    await writeAt(FILE, base, Date.now() - HOUR);
    const first = change(LINES, 30, "edited");
    await handlers.saveText.call(context(0), request(base, first.join("")));
    const outside = change(first, 3, "changed in a terminal");
    await writeAt(FILE, outside.join(""), Date.now() + 1000);
    const second = change(outside, 35, "edited again").join("");
    await handlers.saveText.call(context(0), request(outside.join(""), second));
    expect(await read(FILE)).toBe(second);
  });
});
