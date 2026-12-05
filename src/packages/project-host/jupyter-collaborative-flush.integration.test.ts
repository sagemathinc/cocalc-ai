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

import {
  before,
  after,
  uuid,
  connect,
  server,
  once,
} from "@cocalc/backend/conat/test/sync-doc/setup";
import { SyncClient } from "@cocalc/conat/sync-doc/sync-client";
import { syncdbPath } from "@cocalc/util/jupyter/names";
import { DEFAULT_PROJECT_RUNTIME_HOME } from "@cocalc/util/project-runtime";
import {
  flushJupyterNotebook,
  runtimeIpynbSaves,
} from "./jupyter-collaborative-flush";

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
    syncClient = new SyncClient(client);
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
    expect(await saves.sha1s()).toEqual(new Set());
    const result = await flush();
    expect(result?.from_disk).toBeUndefined();
    expect(await onDisk()).toContain("edited live in CoCalc");
    expect((await saves.sha1s())?.size).toBe(1);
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
