/*
The output of a run that goes on is kept in memory by the persist server. When
that server starts again, the output from before is lost, and who connects after
that must get the rest, and be told that something is missing.

pnpm test ./live-run-restart.test.ts
*/

import {
  before,
  after,
  connect,
  persistServer as initialPersistServer,
  restartServer,
  wait,
} from "@cocalc/backend/conat/test/setup";
import { server as createPersistServer } from "@cocalc/backend/conat/persist";
import {
  getJupyterLiveRun,
  jupyterLiveRunKey,
  jupyterLiveRunPage,
  type JupyterLiveRunRecord,
  JupyterLiveRunWriter,
} from "@cocalc/conat/project/jupyter/live-run";
import { dkv, type DKV } from "@cocalc/conat/sync/dkv";

beforeAll(before);

const run = { path: "a.ipynb", run_id: "r" };
const open = async () =>
  await dkv<JupyterLiveRunRecord>({
    client: connect(),
    name: "live-run-restart",
    ephemeral: true,
    noCache: true,
  });

describe("a run that goes on when the persist server starts again", () => {
  let store: DKV<JupyterLiveRunRecord>;
  let writer: JupyterLiveRunWriter;
  let persistServer;
  const add = (n: number) => {
    for (let i = 0; i < n; i++) {
      writer.add([{ id: "c", run_id: "r", content: { text: "x" } }]);
    }
  };

  it("has 50 batches", async () => {
    store = await open();
    writer = new JupyterLiveRunWriter(store, run);
    add(50);
    await store.save();
    await wait({ until: () => store.isStable() });
    const reader = await open();
    expect(getJupyterLiveRun(reader, "r")!.batches.length).toBe(50);
    reader.close();
  });

  it("is told to a new reader without any more output", async () => {
    await restartServer();
    await initialPersistServer.close();
    persistServer = createPersistServer({ client: connect() });
    await wait({
      timeout: 20_000,
      until: () => getJupyterLiveRun(store, "r")?.first_seq === 51,
    });
    await store.save();
    const reader = await open();
    const snapshot = getJupyterLiveRun(reader, "r")!;
    expect(snapshot).toMatchObject({ first_seq: 51, batches: [] });
    expect(() => jupyterLiveRunPage(snapshot, 0)).toThrow("not kept anymore");
    // the one record for older readers has everything
    const old: any = reader.get(jupyterLiveRunKey(run));
    expect(old.batches.length).toBeGreaterThan(0);
    reader.close();
  }, 30_000);

  it("shows the output after that, and its end", async () => {
    add(10);
    writer.finish();
    await store.save();
    const reader = await open();
    const { batches, done } = getJupyterLiveRun(reader, "r")!;
    expect(batches.map(({ seq }) => seq)).toEqual(
      Array.from({ length: 10 }, (_, i) => 51 + i),
    );
    expect(done).toBe(true);
    const old: any = reader.get(jupyterLiveRunKey(run));
    expect(old.batches.length).toBe(60);
    expect(old.done).toBe(true);
    reader.close();
    store.close();
  });

  afterAll(async () => {
    await persistServer?.close();
    await after();
  });
});
