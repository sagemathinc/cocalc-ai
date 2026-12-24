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
  openJupyterLiveRunStore,
} from "@cocalc/conat/project/jupyter/live-run";
import {
  jupyterClient,
  jupyterServer,
} from "@cocalc/conat/project/jupyter/run-code";
import { dkv, type DKV } from "@cocalc/conat/sync/dkv";
import { uuid } from "@cocalc/util/misc";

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
  });
});

// The messages are different from those above: with all that the server of runs
// makes of them.
describe("a cell that goes on when the persist server starts again", () => {
  const project_id = uuid();
  const cells = [{ id: "c", input: "..." }];
  let persistServer, server, client, store: DKV<JupyterLiveRunRecord>;
  let goOn: () => void = () => {};
  const paused = new Promise<void>((resolve) => (goOn = resolve));

  it("has the first part of its output", async () => {
    persistServer = createPersistServer({ client: connect() });
    async function* output() {
      yield { msg_type: "run_start", lifecycle: "run_start" };
      yield { id: "c", msg_type: "cell_start", lifecycle: "cell_start" };
      yield { id: "c", msg_type: "stream", content: { name: "a", text: "1" } };
      await paused;
      yield { id: "c", msg_type: "stream", content: { name: "b", text: "2" } };
      yield { id: "c", msg_type: "cell_done", lifecycle: "cell_done" };
      yield { msg_type: "run_done", lifecycle: "run_done" };
    }
    server = jupyterServer({
      client: connect(),
      project_id,
      run: async () => output() as any,
      outputHandler: () => ({ process: () => {}, done: () => {} }),
      getKernelStatus: async () => ({
        backend_state: "running",
        kernel_state: "busy",
      }),
    });
    client = jupyterClient({ path: "b.ipynb", project_id, client: connect() });
    const iter = await client.run(cells, { run_id: "s" });
    void (async () => {
      try {
        for await (const _ of iter) {
        }
      } catch {
        // who asked for the run is gone when the server starts again
      }
    })();
    store = await openJupyterLiveRunStore({
      client: connect(),
      project_id,
      path: "b.ipynb",
    });
    await wait({ until: () => getJupyterLiveRun(store, "s")?.last_seq === 3 });
  });

  it("does not promise what is lost", async () => {
    await restartServer();
    await persistServer.close();
    persistServer = createPersistServer({ client: connect() });
    await wait({
      timeout: 20_000,
      until: () => getJupyterLiveRun(store, "s")?.first_seq === 4,
    });
    goOn();
    await wait({
      timeout: 10_000,
      until: () => getJupyterLiveRun(store, "s")?.done === true,
    });
    const { batches } = getJupyterLiveRun(store, "s")!;
    const mesgs = batches.flatMap(({ mesgs }) => mesgs);
    expect(mesgs[0]).toMatchObject({ content: { name: "b", text: "2" } });
  }, 40_000);

  afterAll(async () => {
    goOn();
    store?.close();
    client?.close();
    server?.close();
    await persistServer?.close();
  });
});

afterAll(after);
