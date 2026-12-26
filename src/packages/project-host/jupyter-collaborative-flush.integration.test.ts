/*
 * This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 * License: MS-RSL - see LICENSE.md for details
 */

/*
Collecting a notebook (flush_collaborative) saves its live history to the
.ipynb first, so the newest edits are collected.  It must never save an older
history over a newer file: a student who opened the notebook in CoCalc once,
then changed it elsewhere (JupyterLab, a terminal, an upload, git), would get
both the collected copy and their own file reverted.

Real persist and file servers; the notebook's live history is a syncdb like
the one its editors use.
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
import { uuidsha1 } from "@cocalc/backend/sha1";
import { SyncClient } from "@cocalc/conat/sync-doc/sync-client";
import { export_to_ipynb } from "@cocalc/jupyter/ipynb/export-to-ipynb";
import { syncdbPath } from "@cocalc/util/jupyter/names";
import { DEFAULT_PROJECT_RUNTIME_HOME } from "@cocalc/util/project-runtime";
import {
  flushJupyterNotebook,
  runtimeIpynbSaves,
} from "./jupyter-collaborative-flush";
import {
  MAX_NOTEBOOK_PICTURES_BYTES,
  notebookPictureStore,
  notebookRoom,
  type NotebookPictureStore,
} from "./jupyter-notebook-pictures";

// a made-up image pasted into a text cell: the hub has its bytes
const PASTED = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
const PASTED_UUID = uuidsha1(PASTED);
jest.mock("@cocalc/lite/hub/api", () => ({
  hubApi: {
    db: {
      getBlob: async ({ uuid }) =>
        uuid === PASTED_UUID ? { blob: PASTED.toString("base64") } : undefined,
    },
  },
}));

beforeAll(before);
afterAll(after);
jest.setTimeout(60_000);

const NOTEBOOK = "hw/a.ipynb";

function ipynb(source: string): string {
  return JSON.stringify({
    cells: [
      {
        cell_type: "code",
        id: "c1",
        metadata: {},
        execution_count: null,
        outputs: [],
        source,
      },
    ],
    metadata: { kernelspec: { name: "python3", display_name: "Python 3" } },
    nbformat: 4,
    nbformat_minor: 5,
  });
}

describe("collecting a notebook", () => {
  const project_id = uuid();
  let fs: any;
  let syncClient: SyncClient;
  let live: any;
  // CoCalc's recorded saves of the notebook, in its real runtime state
  let saves: ReturnType<typeof runtimeIpynbSaves>;

  beforeAll(async () => {
    const client = connect();
    fs = client.fs({ project_id, service: server.service });
    // The flush doesn't use the editor's connection. On a host it uses the
    // host's (main.ts gives it to initFileServer, file-server.ts). Documents of
    // the same connection share a table, which gets an edit only when the
    // server sends it back: that can be after live.save() returned.
    syncClient = new SyncClient(connect());
    saves = runtimeIpynbSaves({ client, project_id, notebook_path: NOTEBOOK });
    await fs.mkdir("hw", { recursive: true });
    // what was on disk when the notebook was last opened, long ago
    await fs.writeFile(NOTEBOOK, ipynb("old"));
    const past = new Date(Date.now() - 3600_000);
    await fs.utimes(NOTEBOOK, past, past);
    // its live history, as an editor in CoCalc left it
    live = client.sync.db({
      project_id,
      service: server.service,
      path: syncdbPath(`${DEFAULT_PROJECT_RUNTIME_HOME}/${NOTEBOOK}`),
      primary_keys: ["type", "id"],
      string_cols: ["input"],
      noSaveToDisk: true,
      // (this test's file server has no /home/user to watch)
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
      input: "edited live in CoCalc",
    });
    live.commit();
    await live.save();
  });
  afterAll(async () => {
    await saves?.close();
    await live?.close();
    syncClient.close();
  });

  const flush = async () =>
    await flushJupyterNotebook({
      project_id,
      notebook_path: NOTEBOOK,
      actor_account_id: uuid(),
      filesystem: fs,
      syncClient,
      ipynbSaves: saves,
    });
  const onDisk = async () => `${await fs.readFile(NOTEBOOK, "utf8")}`;

  it("saves live edits newer than the file, and records the save", async () => {
    // no save recorded yet: decided by time (the file is an hour older)
    expect(await saves.saves()).toEqual([]);
    const result = await flush();
    // (undefined would mean that it saw no live history)
    expect(result).toMatchObject({ path: NOTEBOOK });
    expect(result?.from_disk).toBeUndefined();
    expect(await onDisk()).toContain("edited live in CoCalc");
    expect((await saves.saves())?.length).toBe(1);
  });

  it("never overwrites a file changed outside CoCalc while it is being saved", async () => {
    // a newer live edit, so the history is saved: but the file is changed
    // outside CoCalc just before the write lands
    live.set({ type: "cell", id: "c1", input: "edited live, to be saved" });
    live.commit();
    await live.save();
    const external = ipynb("edited in a terminal during the save");
    const racing = Object.create(fs);
    let raced = false;
    racing.writeFileIfUnchanged = async (...args: any[]) => {
      if (!raced) {
        raced = true;
        await fs.writeFile(NOTEBOOK, external);
      }
      return await fs.writeFileIfUnchanged(...args);
    };
    let result: any;
    try {
      result = await flushJupyterNotebook({
        project_id,
        notebook_path: NOTEBOOK,
        actor_account_id: uuid(),
        filesystem: racing,
        syncClient,
        ipynbSaves: saves,
      });
    } catch (err) {
      expect(`${err}`).toMatch(/changed both in CoCalc/);
    }
    expect(raced).toBe(true);
    expect(await onDisk()).toBe(external);
    if (result != null) expect(result.from_disk).toBe(true);
  });

  it("refuses to collect a file changed elsewhere too close to the newest edit", async () => {
    // changed outside CoCalc moments after the newest live edit: which is
    // newer can't be told from the times
    const external = ipynb("edited in JupyterLab, after CoCalc");
    await fs.writeFile(NOTEBOOK, external);
    await expect(flush()).rejects.toThrow(/changed both in CoCalc/);
    expect(await onDisk()).toBe(external);
  });

  it("never saves the live history over a file changed well after it", async () => {
    const external = await onDisk();
    const later = new Date(Date.now() + 3600_000);
    await fs.utimes(NOTEBOOK, later, later);

    const result = await flush();
    expect(await onDisk()).toBe(external);
    expect(result).toMatchObject({
      path: NOTEBOOK,
      from_disk: true,
      bytes: Buffer.byteLength(external),
    });
  });

  it("still never saves over it after a later live edit", async () => {
    // the external change is not in the live history until it is imported
    // (when the notebook is next opened), so the history is not newer
    live.set({ type: "cell", id: "c1", input: "edited live again" });
    live.commit();
    await live.save();
    const external = `${await onDisk()}`;

    const result = await flush();
    expect(result?.from_disk).toBe(true);
    expect(await onDisk()).toBe(external);
  });
});

// The common case: the notebook was closed earlier, so nothing records
// CoCalc's saves any more, and the history is decided on by time.
describe("collecting a notebook closed earlier and then changed elsewhere", () => {
  const project_id = uuid();
  let fs: any;
  let syncClient: SyncClient;
  let live: any;

  beforeAll(async () => {
    const client = connect();
    fs = client.fs({ project_id, service: server.service });
    syncClient = new SyncClient(client);
    await fs.mkdir("hw", { recursive: true });
    await fs.writeFile(NOTEBOOK, ipynb("old"));
    const past = new Date(Date.now() - 3600_000);
    await fs.utimes(NOTEBOOK, past, past);
    live = client.sync.db({
      project_id,
      service: server.service,
      path: syncdbPath(`${DEFAULT_PROJECT_RUNTIME_HOME}/${NOTEBOOK}`),
      primary_keys: ["type", "id"],
      string_cols: ["input"],
      firstReadLockTimeout: 1,
    });
    await once(live, "ready");
    live.set({ type: "settings", kernel: "python3" });
    live.set({
      type: "cell",
      id: "c1",
      pos: 0,
      cell_type: "code",
      input: "edited live",
    });
    live.commit();
    await live.save();
    await live.close();
  });
  afterAll(() => syncClient.close());

  it("collects a file changed well after the newest edit as it is, without recorded saves", async () => {
    const external = ipynb("edited in a terminal, after CoCalc");
    await fs.writeFile(NOTEBOOK, external);
    const later = new Date(Date.now() + 3600_000);
    await fs.utimes(NOTEBOOK, later, later);
    const result = await flushJupyterNotebook({
      project_id,
      notebook_path: NOTEBOOK,
      actor_account_id: uuid(),
      filesystem: fs,
      syncClient,
    });
    expect(result?.from_disk).toBe(true);
    expect(`${await fs.readFile(NOTEBOOK, "utf8")}`).toBe(external);
  });
});

// Pictures in a cell's output are kept in the notebook's blob store, and its
// live history has only their sha1.  The .ipynb must have the pictures.
describe("collecting a notebook with a picture in an output", () => {
  const PNG = Buffer.from("made-up picture bytes, longer than nothing");
  const PNG_SHA1 = createHash("sha1").update(PNG).digest("hex");
  const HTML = "<b>made-up frame</b>";
  const HTML_SHA1 = createHash("sha1").update(HTML).digest("hex");
  let syncClient: SyncClient;
  let client: any;

  beforeAll(() => {
    client = connect();
    syncClient = new SyncClient(client);
  });
  afterAll(() => syncClient.close());

  // A notebook with one run cell, as an editor in CoCalc left it: its live
  // history, and its file (written by save, given what the editor exports).
  async function closedNotebook({
    store = true,
    save,
    savedLongAgo = false,
    pasted = false,
    picture = PNG,
    shown = 1,
  }: {
    // are the pictures in the blob store?
    store?: boolean;
    save?: (exported: any) => string;
    savedLongAgo?: boolean;
    // is there also a text cell with an image pasted into it?
    pasted?: boolean;
    picture?: Buffer;
    // how many cells show the picture (the file has only the first of them)
    shown?: number;
  } = {}) {
    const pictureSha1 = createHash("sha1").update(picture).digest("hex");
    const project_id = uuid();
    const fs: any = client.fs({ project_id, service: server.service });
    await fs.mkdir("hw", { recursive: true });
    await fs.writeFile(NOTEBOOK, ipynb("old"));
    const past = new Date(Date.now() - 3600_000);
    await fs.utimes(NOTEBOOK, past, past);
    const live: any = client.sync.db({
      project_id,
      service: server.service,
      path: syncdbPath(`${DEFAULT_PROJECT_RUNTIME_HOME}/${NOTEBOOK}`),
      primary_keys: ["type", "id"],
      string_cols: ["input"],
      noSaveToDisk: true,
      noBackendFsWatch: true,
      firstReadLockTimeout: 1,
    });
    await once(live, "ready");
    live.set({ type: "settings", kernel: "python3" });
    const cell = {
      type: "cell",
      id: "c1",
      pos: 0,
      cell_type: "code",
      input: "plot()",
      exec_count: 3,
      output: {
        0: { name: "stdout", text: "a\nb\n" },
        1: {
          data: { "image/png": pictureSha1, "text/plain": "<Figure>" },
          exec_count: 3,
        },
        2: { data: { iframe: HTML_SHA1 }, exec_count: 3 },
      },
    };
    live.set(cell);
    for (let n = 1; n < shown; n++) {
      live.set({
        ...cell,
        id: `again${n}`,
        pos: 1 + n,
        output: { 0: cell.output[1] },
      });
    }
    if (pasted) {
      live.set({
        type: "cell",
        id: "c2",
        pos: 1,
        cell_type: "markdown",
        input: `look: ![](/blobs/pasted.png?uuid=${PASTED_UUID})`,
      });
    }
    live.commit();
    await live.save();
    await live.close();
    if (store) {
      const blobs = client.sync.akv({
        name: `jupyter${DEFAULT_PROJECT_RUNTIME_HOME}/${NOTEBOOK}`,
        project_id,
      });
      await blobs.set(pictureSha1, picture);
      await blobs.set(HTML_SHA1, Buffer.from(HTML));
      blobs.close();
    }
    if (save != null) {
      // what the editor in the browser saves (get_ipynb in
      // jupyter/redux/store.ts, with the kernel's language_info)
      const exported = export_to_ipynb({
        cells: { c1: structuredClone(cell) as any },
        cell_list: ["c1"],
        metadata: undefined,
        kernelspec: {
          name: "python3",
          display_name: "Python 3 (made up)",
          language: "python",
        },
        language_info: { name: "python", version: "3.12.3" },
        blob_store: {
          getBase64: (sha1) =>
            sha1 === pictureSha1 ? picture.toString("base64") : null,
          getString: (sha1) => (sha1 === HTML_SHA1 ? HTML : null),
        },
      });
      await fs.writeFile(NOTEBOOK, save(exported));
      if (savedLongAgo) await fs.utimes(NOTEBOOK, past, past);
    }
    const flush = async (other?: NotebookPictureStore) => {
      const pictures =
        other ??
        notebookPictureStore({
          client,
          project_id,
          notebook_path: NOTEBOOK,
        });
      try {
        return await flushJupyterNotebook({
          project_id,
          notebook_path: NOTEBOOK,
          actor_account_id: uuid(),
          filesystem: fs,
          syncClient,
          pictures,
        });
      } finally {
        pictures.close();
      }
    };
    const onDisk = async () => `${await fs.readFile(NOTEBOOK, "utf8")}`;
    const touch = async (time: Date) => await fs.utimes(NOTEBOOK, time, time);
    return { flush, onDisk, touch, fs };
  }

  it("saves the picture itself to the file, not its sha1", async () => {
    const { flush, onDisk } = await closedNotebook();
    await flush();
    const text = await onDisk();
    expect(text).toContain("plot()");
    expect(text).not.toContain(PNG_SHA1);
    expect(text).not.toContain(HTML_SHA1);
    const { outputs } = JSON.parse(text).cells[0];
    expect(outputs[0]).toMatchObject({ output_type: "stream" });
    expect(outputs[1]).toMatchObject({
      output_type: "execute_result",
      execution_count: 3,
      data: { "image/png": PNG.toString("base64") },
    });
    expect(outputs[2].data["text/html"]).toEqual([HTML]);
  });

  it("keeps a picture that only the file still has", async () => {
    const { flush, onDisk } = await closedNotebook({
      store: false,
      save: (exported) => {
        exported.cells[0].source = ["older"];
        return JSON.stringify(exported);
      },
      savedLongAgo: true,
    });
    const result = await flush();
    expect(result?.missing_pictures).toBeUndefined();
    const { source, outputs } = JSON.parse(await onDisk()).cells[0];
    expect(source).toEqual(["plot()"]);
    expect(outputs[1].data["image/png"]).toBe(PNG.toString("base64"));
    expect(outputs[2].data["text/html"]).toEqual([HTML]);
  });

  it("says how many pictures are gone everywhere, and saves no sha1 for them", async () => {
    const { flush, onDisk } = await closedNotebook({ store: false });
    expect(await flush()).toMatchObject({ missing_pictures: 2 });
    const text = await onDisk();
    expect(text).toContain("plot()");
    expect(text).toContain("<Figure>");
    expect(text).not.toContain(PNG_SHA1);
    expect(text).not.toContain(HTML_SHA1);
  });

  it("collects as it is a file that is what CoCalc saves, though closed long ago", async () => {
    // the record of saves is gone, and the save was moments after the last
    // edit: the normal state of finished homework
    const { flush, onDisk } = await closedNotebook({
      save: (exported) => JSON.stringify(exported, undefined, 2),
    });
    const before = await onDisk();
    const result = await flush();
    expect(result).toMatchObject({
      path: NOTEBOOK,
      bytes: Buffer.byteLength(before),
    });
    expect(await onDisk()).toBe(before);
  });

  it("still refuses a file changed outside CoCalc moments after the last edit", async () => {
    const { flush, onDisk } = await closedNotebook({
      save: (exported) => {
        exported.cells[0].source = ["plot()  # changed in JupyterLab"];
        return JSON.stringify(exported, undefined, 2);
      },
    });
    const before = await onDisk();
    await expect(flush()).rejects.toThrow(/changed both in CoCalc/);
    expect(await onDisk()).toBe(before);
  });

  // a store with made-up pictures of the given size
  function sizedStore(bytes: number) {
    const asked: string[] = [];
    return {
      asked,
      get: async (hash: string) => {
        asked.push(hash);
        return new Uint8Array(bytes);
      },
      close: () => {},
    };
  }

  it("refuses a notebook with too large pictures, and leaves its file as it is", async () => {
    const { flush, onDisk } = await closedNotebook();
    const before = await onDisk();
    const store = sizedStore(MAX_NOTEBOOK_PICTURES_BYTES + 1);
    await expect(flush(store)).rejects.toMatchObject({
      name: "NotebookPicturesTooLarge",
      code: "E2BIG",
      message: expect.stringMatching(
        /"hw\/a\.ipynb" can't be saved .* at least 32\.0 MB, over the limit of 32\.0 MB \(its file has 0\.0 MB .* Collect button/,
      ),
    });
    // it stopped at the limit: the second picture was never asked for
    expect(store.asked.length).toBe(1);
    expect(await onDisk()).toBe(before);
    // and the next notebook can be saved
    await flush();
    expect(await onDisk()).toContain(PNG.toString("base64"));
  });

  it("counts the pictures that are in the file", async () => {
    const big = Buffer.alloc(MAX_NOTEBOOK_PICTURES_BYTES + 3);
    const { flush, onDisk } = await closedNotebook({
      store: false,
      save: (exported) => {
        exported.cells[0].outputs[1].data["image/png"] = big.toString("base64");
        return JSON.stringify(exported);
      },
      savedLongAgo: true,
    });
    const before = await onDisk();
    await expect(flush()).rejects.toThrow(/over the limit .*its file has 42/);
    expect((await onDisk()) === before).toBe(true);
  });

  it("counts on after a value in the store that isn't bytes", async () => {
    const { flush, onDisk } = await closedNotebook();
    const before = await onDisk();
    const values: any[] = [
      "text",
      new Uint8Array(MAX_NOTEBOOK_PICTURES_BYTES + 1),
    ];
    await expect(
      flush({ get: async () => values.shift(), close: () => {} }),
    ).rejects.toMatchObject({ name: "NotebookPicturesTooLarge" });
    expect(await onDisk()).toBe(before);
  });

  it("doesn't mind a large picture in the file that the history no longer has", async () => {
    const { flush, onDisk } = await closedNotebook({
      save: (exported) => {
        exported.cells[0].source = ["older"];
        exported.cells[0].outputs.push({
          output_type: "display_data",
          metadata: {},
          data: {
            "image/png": Buffer.alloc(MAX_NOTEBOOK_PICTURES_BYTES + 3).toString(
              "base64",
            ),
          },
        });
        return JSON.stringify(exported);
      },
      savedLongAgo: true,
    });
    await flush();
    const text = await onDisk();
    expect(text.length).toBeLessThan(10_000);
    expect(text).toContain("plot()");
    expect(text).toContain(PNG.toString("base64"));
  });

  it("collects a file that is newer on disk without looking for pictures", async () => {
    const { flush, onDisk, touch } = await closedNotebook();
    await touch(new Date(Date.now() + 3600_000));
    const before = await onDisk();
    const get = jest.fn(async () => {
      throw Error("the store can't be read");
    });
    expect(await flush({ get, close: () => {} })).toMatchObject({
      from_disk: true,
      bytes: Buffer.byteLength(before),
    });
    expect(get).not.toHaveBeenCalled();
    expect(await onDisk()).toBe(before);
  });

  it("saves nothing if the store can't be read", async () => {
    const { flush, onDisk } = await closedNotebook();
    const before = await onDisk();
    const get = async () => {
      throw Error("the store can't be read");
    };
    await expect(flush({ get, close: () => {} })).rejects.toThrow(
      "the store can't be read",
    );
    expect(await onDisk()).toBe(before);
  });

  it("collects as it is a saved file with an image pasted into a text cell", async () => {
    const { flush, onDisk, fs } = await closedNotebook({
      pasted: true,
    });
    // CoCalc's own save, then nothing more; its record is not looked at here
    await flush();
    const saved = await onDisk();
    expect(JSON.parse(saved).cells[1].attachments).toBeDefined();
    expect(saved).toContain("attachment:");
    await fs.writeFile(NOTEBOOK, saved);
    const result = await flush();
    expect(result).toMatchObject({ bytes: Buffer.byteLength(saved) });
    expect(await onDisk()).toBe(saved);
    // a change outside CoCalc is still seen
    await fs.writeFile(NOTEBOOK, saved.replace("look:", "look here:"));
    await expect(flush()).rejects.toThrow(/changed both in CoCalc/);
  });

  it("counts the pictures of a notebook together", async () => {
    const { flush, onDisk } = await closedNotebook();
    const before = await onDisk();
    const store = sizedStore(MAX_NOTEBOOK_PICTURES_BYTES / 2 + 1);
    await expect(flush(store)).rejects.toThrow(/over the limit/);
    expect(store.asked.length).toBe(2);
    expect(await onDisk()).toBe(before);
  });

  describe("a picture shown by three cells", () => {
    // a store that has the picture with the given size, and the small frame
    function pictureStore(bytes: number) {
      const get = jest.fn(async (hash: string) =>
        hash === PNG_SHA1 ? new Uint8Array(bytes) : Buffer.from(HTML),
      );
      return { get, close: () => {} };
    }
    const third = Math.floor(MAX_NOTEBOOK_PICTURES_BYTES / 3);
    const asked = ({ get }: ReturnType<typeof pictureStore>) =>
      get.mock.calls.filter(([hash]) => hash === PNG_SHA1).length;

    it("counts three times, though it is loaded once", async () => {
      const { flush, onDisk } = await closedNotebook({ shown: 3 });
      const before = await onDisk();
      const store = pictureStore(third + 1);
      await expect(flush(store)).rejects.toThrow(
        /at least 32\.0 MB, over the limit/,
      );
      expect(asked(store)).toBe(1);
      expect(await onDisk()).toBe(before);
    });

    it("is saved in all three below the limit", async () => {
      const { flush, onDisk } = await closedNotebook({ shown: 3 });
      const bytes = third - 1024;
      const store = pictureStore(bytes);
      await flush(store);
      expect(asked(store)).toBe(1);
      const lengths = JSON.parse(await onDisk()).cells.flatMap(({ outputs }) =>
        outputs
          .filter(({ data }) => data?.["image/png"])
          .map(({ data }) => Buffer.byteLength(data["image/png"], "base64")),
      );
      expect(lengths).toEqual([bytes, bytes, bytes]);
    });

    it("counts three times when it comes from the file", async () => {
      const { flush, onDisk } = await closedNotebook({
        shown: 3,
        picture: Buffer.alloc(third + 1, 7),
        store: false,
        save: (exported) => {
          exported.cells[0].source = ["older"];
          return JSON.stringify(exported);
        },
        savedLongAgo: true,
      });
      const before = await onDisk();
      const store = pictureStore(1);
      await expect(flush(store)).rejects.toThrow(/over the limit/);
      expect(asked(store)).toBe(0);
      expect(store.get).not.toHaveBeenCalled();
      expect((await onDisk()) === before).toBe(true);
    });
  });

  it("loads the pictures of one notebook at a time, over all projects", async () => {
    const notebooks = await Promise.all([1, 2, 3].map(() => closedNotebook()));
    let active = 0;
    let most = 0;
    const flushes = notebooks.map(async ({ flush, fs }) => {
      // from its first picture until its file is written
      const write = fs.writeFileIfUnchanged;
      fs.writeFileIfUnchanged = async (...args: any[]) => {
        try {
          return await write(...args);
        } finally {
          active -= 1;
        }
      };
      let counted = false;
      await flush({
        get: async (hash) => {
          if (!counted) {
            counted = true;
            active += 1;
            most = Math.max(most, active);
          }
          await new Promise((resolve) => setTimeout(resolve, 100));
          return hash === PNG_SHA1 ? PNG : Buffer.from(HTML);
        },
        close: () => {},
      });
    });
    await Promise.all(flushes);
    expect(most).toBe(1);
    expect(active).toBe(0);
    for (const { onDisk } of notebooks) {
      expect(await onDisk()).toContain(PNG.toString("base64"));
    }
  });

  it("gives up waiting for other notebooks after a while, and is then not in the way", async () => {
    const first = notebookRoom("first.ipynb");
    const second = notebookRoom("second.ipynb", 20);
    const third = notebookRoom("third.ipynb");
    await first.take();
    const waiting = third.take();
    await expect(second.take()).rejects.toMatchObject({ code: "EBUSY" });
    second.release();
    first.release();
    await waiting;
    third.release();
    await first.take();
    first.release();
  });
});
