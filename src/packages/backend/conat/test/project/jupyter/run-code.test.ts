/*

DEVELOPMENT:

pnpm test `pwd`/run-code.test.ts

*/

import {
  before,
  after,
  connect,
  delay,
  wait,
} from "@cocalc/backend/conat/test/setup";
import {
  jupyterClient,
  jupyterServer,
} from "@cocalc/conat/project/jupyter/run-code";
import { recoverRunOutput } from "@cocalc/conat/project/jupyter/recover-run";
import {
  getJupyterLiveRun,
  jupyterLiveRunKey,
  jupyterLiveRunSubject,
  openJupyterLiveRunStore,
} from "@cocalc/conat/project/jupyter/live-run";
import { uuid } from "@cocalc/util/misc";
import { syncdbPath } from "@cocalc/util/jupyter/names";

// it's really 100+, but tests fails if less than this.
const MIN_EVALS_PER_SECOND = 10;

beforeAll(before);

async function getKernelStatus(_opts: { path: string }) {
  return {
    backend_state: "off" as "off",
    kernel_state: "idle" as "idle",
    identity: "mock-kernel",
  };
}

function withoutRunId(value: any): any {
  if (Array.isArray(value)) {
    return value.map(withoutRunId);
  }
  if (value != null && typeof value == "object") {
    const { run_id, ...rest } = value;
    return rest;
  }
  return value;
}

describe("create very simple mocked jupyter runner and test evaluating code", () => {
  let client1, client2;
  it("create two clients", async () => {
    client1 = connect();
    client2 = connect();
  });

  let server;
  const project_id = uuid();
  it("create jupyter code run server", () => {
    // running code with this just results in two responses: the path and the cells
    async function run({ path, cells }) {
      async function* runner() {
        yield { path, id: "0" };
        yield { cells, id: "0" };
      }
      return runner();
    }

    server = jupyterServer({
      client: client1,
      project_id,
      run,
      getKernelStatus,
    });
  });

  let client;
  const path = "a.ipynb";
  const cells = [{ id: "a", input: "2+3" }];
  it("create a jupyter client, then run some code", async () => {
    client = jupyterClient({ path, project_id, client: client2 });
    const iter = await client.run(cells);
    const v: any[] = [];
    for await (const output of iter) {
      v.push(...output);
    }
    expect(withoutRunId(v)).toEqual([
      { path, id: "0" },
      { cells, id: "0" },
    ]);
  });

  it("reports the kernel generation", async () => {
    expect(await client.getKernelStatus()).toEqual({
      backend_state: "off",
      kernel_state: "idle",
      identity: "mock-kernel",
    });
  });

  it("reads retained output pages through a fresh client without rerunning code", async () => {
    const run_id = uuid();
    const expected: any[] = [];
    for await (const batch of await client.run(cells, { run_id }))
      expected.push(...batch);
    const fresh = jupyterClient({ path, project_id, client: client2 });
    try {
      const output: any[] = [];
      let cursor = 0;
      for (;;) {
        const page = await fresh.getRun(run_id, {
          after_seq: cursor,
          limit: 1,
        });
        expect(page).toMatchObject({ run_id, done: true });
        output.push(...page!.batches.flatMap((batch) => batch.mesgs));
        cursor = page!.next_seq;
        if (!page!.has_more) break;
      }
      expect(output).toEqual(expected);
      expect(await fresh.getRun(uuid())).toBeNull();
    } finally {
      fresh.close();
    }
  });

  it("start iterating over the output after waiting", async () => {
    // this is the same as the previous test, except we insert a
    // delay from when we create the iterator, and when we start
    // reading values out of it.  This is important to test, because
    // it was broken in my first implementation, and is a common mistake
    // when implementing async iterators.
    client.verbose = true;
    const iter = await client.run(cells);
    const v: any[] = [];
    await delay(500);
    for await (const output of iter) {
      v.push(...output);
    }
    expect(withoutRunId(v)).toEqual([
      { path, id: "0" },
      { cells, id: "0" },
    ]);
  });

  it("reports the run ack without waiting for it", async () => {
    const seen: any[] = [];
    let ack: any | undefined;
    const iter = await client.run(cells, {
      waitForAck: false,
      run_id: "ack-test-run",
      onAck: (value) => {
        ack = value;
      },
    });
    for await (const output of iter) {
      seen.push(...output);
    }
    await wait({
      until: () => ack != null,
      timeout: 5_000,
      interval: 25,
      desc: "run ack callback",
    });
    expect(ack).toMatchObject({
      run_id: "ack-test-run",
    });
    expect(typeof ack.server_received_at_ms).toBe("number");
    expect(withoutRunId(seen)).toEqual([
      { path, id: "0" },
      { cells, id: "0" },
    ]);
  });

  it("does not materially block the first batch on the delayed ack", async () => {
    const delayedRawClient = connect();
    let ackAt: number | null = null;
    let firstBatchAt: number | null = null;
    server.once("connection", (socket) => {
      const origWrite = socket.write.bind(socket);
      socket.write = (data, opts) => {
        setTimeout(() => {
          origWrite(data, opts);
        }, 50);
      };
    });
    const delayedClient = jupyterClient({
      path,
      project_id,
      client: delayedRawClient,
    });
    const origRequest = delayedClient.socket.request.bind(delayedClient.socket);
    delayedClient.socket.request = async (data, options) => {
      await delay(50);
      const resp = await origRequest(data, options);
      await delay(50);
      return resp;
    };
    try {
      const iter = await delayedClient.run(cells, {
        waitForAck: false,
        run_id: "rtt-shim-run",
        onAck: () => {
          ackAt = Date.now();
        },
      });
      for await (const _output of iter) {
        if (firstBatchAt == null) {
          firstBatchAt = Date.now();
        }
      }
      expect(firstBatchAt).not.toBeNull();
      // The event loop can schedule the ack callback and first output batch a
      // few milliseconds apart in either order. In some runs the delayed ack
      // arrives after iteration has already finished, which is also fine since
      // the point of this path is that first visible output must not be gated
      // on the ack.
      if (ackAt != null) {
        expect(firstBatchAt!).toBeLessThanOrEqual(ackAt + 20);
      }
    } finally {
      delayedClient.close();
      delayedRawClient.close();
    }
  });

  const count = 100;
  it(`run ${count} evaluations to ensure that the speed is reasonable (and also everything is kept properly ordered, etc.)`, async () => {
    const start = Date.now();
    for (let i = 0; i < count; i++) {
      const v: any[] = [];
      const cells = [{ id: `${i}`, input: `${i} + ${i}` }];
      for await (const output of await client.run(cells)) {
        v.push(...output);
      }
      expect(withoutRunId(v)).toEqual([
        { path, id: "0" },
        { cells, id: "0" },
      ]);
    }
    const evalsPerSecond = Math.floor((1000 * count) / (Date.now() - start));
    if (process.env.BENCH) {
      console.log({ evalsPerSecond });
    }
    expect(evalsPerSecond).toBeGreaterThan(MIN_EVALS_PER_SECOND);
  });

  it("cleans up", () => {
    server.close();
    client.close();
  });
});

describe("create simple mocked jupyter runner that does actually eval an expression", () => {
  let client1, client2;
  it("create two clients", async () => {
    client1 = connect();
    client2 = connect();
  });

  let server;
  const project_id = uuid();
  it("create jupyter code run server", () => {
    // running code with this just results in two responses: the path and the cells
    async function run({ cells }) {
      async function* runner() {
        for (const { id, input } of cells) {
          yield { id, output: eval(input) };
        }
      }
      return runner();
    }

    server = jupyterServer({
      client: client1,
      project_id,
      run,
      getKernelStatus,
    });
  });

  let client;
  const path = "b.ipynb";
  const cells = [
    { id: "a", input: "2+3" },
    { id: "b", input: "3**5" },
  ];
  it("create a jupyter client, then run some code", async () => {
    client = jupyterClient({
      path,
      project_id,
      client: client2,
    });
    const iter = await client.run(cells);
    const v: any[] = [];
    for await (const output of iter) {
      v.push(...output);
    }
    expect(withoutRunId(v)).toEqual([
      { id: "a", output: 5 },
      { id: "b", output: 243 },
    ]);
  });

  it("run code that FAILS and see error is visible to client properly", async () => {
    const iter = await client.run([
      { id: "a", input: "2+3" },
      { id: "b", input: "2+invalid" },
    ]);
    try {
      for await (const _ of iter) {
      }
    } catch (err) {
      expect(`${err}`).toContain("ReferenceError: invalid is not defined");
    }
  });

  it("cleans up", () => {
    server.close();
    client.close();
  });
});

describe("create mocked jupyter runner that does failover to backend output management when client disconnects", () => {
  let client1, client2;
  it("create two clients", async () => {
    client1 = connect();
    client2 = connect();
  });

  const path = "b.ipynb";
  const cells = [
    { id: "a", input: "10*(2+3)" },
    { id: "b", input: "100" },
  ];
  let server;
  const project_id = uuid();
  let handler: any = null;

  it("create jupyter code run server that also takes as long as the output to run", () => {
    async function run({ cells }) {
      async function* runner() {
        for (const { id, input } of cells) {
          const output = eval(input);
          await delay(output);
          yield { id, output };
        }
      }
      return runner();
    }

    class OutputHandler {
      messages: any[] = [];

      constructor(public cells) {}

      process = (mesg: any) => {
        this.messages.push(mesg);
      };
      done = () => {
        this.messages.push({ done: true });
      };
    }

    function outputHandler({ path: path0, cells }) {
      if (path0 != path) {
        throw Error(`path must be ${path}`);
      }
      handler = new OutputHandler(cells);
      return handler;
    }

    server = jupyterServer({
      client: client1,
      project_id,
      run,
      outputHandler,
      getKernelStatus,
    });
  });

  let client;
  it("create a jupyter client, then run some code (doesn't use output handler)", async () => {
    client = jupyterClient({
      path,
      project_id,
      client: client2,
    });
    const iter = await client.run(cells);
    const v: any[] = [];
    for await (const output of iter) {
      v.push(output);
    }
    expect(withoutRunId(v)).toEqual([
      [{ id: "a", output: 50 }],
      [{ id: "b", output: 100 }],
    ]);
  });

  it("starts code running then closes the client, which causes output to have to be placed in the handler instead.", async () => {
    await client.run(cells);
    client.close();
    await wait({
      until: () => {
        return handler.messages.length >= 3;
      },
    });
    expect(withoutRunId(handler.messages)).toEqual([
      { id: "a", output: 50 },
      { id: "b", output: 100 },
      { done: true },
    ]);
  });

  it("cleans up", () => {
    server.close();
    client.close();
  });
});

describe("fallback keeps full notebook output after disconnect", () => {
  let client1, client2;
  it("create two clients", async () => {
    client1 = connect();
    client2 = connect();
  });

  const path = "c.ipynb";
  const project_id = uuid();
  let server;
  let handler: any = null;
  let produced = 0;

  it("create jupyter code run server", () => {
    async function run({ cells }) {
      async function* runner() {
        for (const { id } of cells) {
          for (let i = 0; i < 40; i++) {
            produced += 1;
            yield { id, output: i };
            await delay(5);
          }
        }
      }
      return runner();
    }

    class OutputHandler {
      messages: any[] = [];
      process = (mesg: any) => {
        this.messages.push(mesg);
      };
      done = () => {
        this.messages.push({ done: true });
      };
    }

    function outputHandler({ path: path0 }) {
      if (path0 != path) {
        throw Error(`path must be ${path}`);
      }
      handler = new OutputHandler();
      return handler;
    }

    server = jupyterServer({
      client: client1,
      project_id,
      run,
      outputHandler,
      getKernelStatus,
    });
  });

  let client;
  it("disconnect after limit is exceeded, then fallback still keeps full output", async () => {
    client = jupyterClient({
      path,
      project_id,
      client: client2,
    });

    await client.run([{ id: "cell-a", input: "x" }], { limit: 5 });
    await wait({
      until: () => produced >= 20,
    });

    client.close();

    await wait({
      until: () => handler?.messages?.some((m) => m?.done),
    });

    const messages = withoutRunId(handler.messages);
    expect(messages).toContainEqual({ id: "cell-a", output: 0 });
    expect(messages).toContainEqual({ id: "cell-a", output: 39 });
    expect(messages).toContainEqual({ done: true });
  });

  it("cleans up", () => {
    server.close();
    client.close();
  });
});

describe("mirror output handler keeps final notebook state without disconnect", () => {
  let client1, client2;
  it("create two clients", async () => {
    client1 = connect();
    client2 = connect();
  });

  const path = "mirror-final.ipynb";
  const project_id = uuid();
  let server;
  let handler: any = null;

  it("create jupyter code run server with mirrored backend output", () => {
    async function run({ cells }) {
      async function* runner() {
        for (const { id } of cells) {
          yield {
            id,
            msg_type: "stream",
            content: { name: "stdout", text: "0\n" },
          };
          await delay(5);
          yield {
            id,
            msg_type: "stream",
            content: { name: "stdout", text: "1\n" },
          };
          await delay(5);
        }
      }
      return runner();
    }

    class OutputHandler {
      messages: any[] = [];
      process = (mesg: any) => {
        this.messages.push(mesg);
      };
      done = () => {
        this.messages.push({ done: true });
      };
    }

    function outputHandler({ path: path0 }) {
      if (path0 != path) {
        throw Error(`path must be ${path}`);
      }
      handler = new OutputHandler();
      return handler;
    }

    server = jupyterServer({
      client: client1,
      project_id,
      run,
      outputHandler,
      mirrorOutputHandler: true,
      getKernelStatus,
    });
  });

  let client;
  it("mirrors final output to backend handler even while client stays connected", async () => {
    client = jupyterClient({
      path,
      project_id,
      client: client2,
    });
    const iter = await client.run([{ id: "cell-a", input: "x" }]);
    for await (const _batch of iter) {
      // wait for completion
    }
    expect(withoutRunId(handler.messages)).toEqual([
      {
        id: "cell-a",
        content: { name: "stdout", text: "0\n" },
        msg_type: "stream",
      },
      {
        id: "cell-a",
        content: { name: "stdout", text: "1\n" },
        msg_type: "stream",
      },
      { done: true },
    ]);
  });

  it("cleans up", () => {
    server.close();
    client.close();
  });
});

describe("disconnect still flushes final live replay batches", () => {
  let client1, client2;
  it("create two clients", async () => {
    client1 = connect();
    client2 = connect();
  });

  const path = "disconnect-flush.ipynb";
  const project_id = uuid();
  let server;
  let produced = 0;

  it("create jupyter code run server", () => {
    async function run({ cells }) {
      async function* runner() {
        for (const { id } of cells) {
          for (let i = 0; i < 50; i++) {
            produced += 1;
            yield {
              id,
              msg_type: "stream",
              content: { name: "stdout", text: `${i}\n` },
            };
            await delay(5);
          }
        }
      }
      return runner();
    }

    server = jupyterServer({
      client: client1,
      project_id,
      run,
      outputHandler: () => ({
        process() {},
        done() {},
      }),
      getKernelStatus,
    });
  });

  let client;
  it("publishes the final output and lifecycle after disconnect", async () => {
    const run_id = "disconnect-flush-1";
    client = jupyterClient({
      path,
      project_id,
      client: client2,
    });

    await client.run([{ id: "cell-a", input: "x" }], {
      run_id,
      waitForAck: false,
    });
    await wait({ until: () => produced >= 20 });
    client.close();

    const store = await openJupyterLiveRunStore({
      client: client1,
      project_id,
      path,
    });
    await wait({
      until: () => {
        const snapshot = getJupyterLiveRun(store, run_id);
        return snapshot?.done === true;
      },
    });

    const snapshot = getJupyterLiveRun(store, run_id);
    expect(snapshot).toBeDefined();
    const mesgs = (snapshot?.batches ?? []).flatMap((batch) => batch.mesgs);
    const text = mesgs
      .filter((mesg) => mesg.msg_type === "stream")
      .map((mesg) => mesg.content?.text ?? "")
      .join("");
    const numbers = text
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .map((x) => parseInt(x, 10));
    expect(numbers).toEqual(Array.from({ length: 50 }, (_, i) => i));
    expect(snapshot?.done).toBe(true);
  });

  it("cleans up", () => {
    server.close();
    client.close();
  });
});

describe("coalesces adjacent stream messages before applying limit", () => {
  let client1, client2;
  it("create two clients", async () => {
    client1 = connect();
    client2 = connect();
  });

  const path = "d.ipynb";
  const project_id = uuid();
  let server;

  it("create jupyter code run server", () => {
    async function run({ cells }) {
      async function* runner() {
        for (const { id } of cells) {
          for (let i = 0; i < 200; i++) {
            yield {
              id,
              msg_type: "stream",
              content: { name: "stdout", text: `${i} ` },
            };
          }
        }
      }
      return runner();
    }

    server = jupyterServer({
      client: client1,
      project_id,
      run,
      getKernelStatus,
    });
  });

  let client;
  it("stream output is coalesced so tiny flushes do not trigger more_output", async () => {
    client = jupyterClient({
      path,
      project_id,
      client: client2,
    });
    const outputs: any[] = [];
    const iter = await client.run([{ id: "cell-a", input: "x" }], { limit: 5 });
    for await (const batch of iter) {
      outputs.push(...batch);
    }
    const stream = outputs.filter((x) => x.msg_type === "stream");
    // The first chunk may be fast-laned for latency, so stream output can
    // arrive split into two coalesced chunks instead of one.
    expect(stream.length).toBeGreaterThan(0);
    expect(stream.length).toBeLessThanOrEqual(2);
    for (const s of stream) {
      expect(s).toMatchObject({
        id: "cell-a",
        msg_type: "stream",
        content: { name: "stdout" },
      });
    }
    const allText = stream.map((x) => x.content?.text ?? "").join("");
    expect(allText).toContain("0 ");
    expect(allText).toContain("199 ");
    expect(outputs.some((x) => x.more_output)).toBe(false);
  });

  it("stored live-run snapshot does not duplicate earlier stream chunks", async () => {
    const path2 = "coalesce-replay.ipynb";
    const run_id = "coalesce-replay-1";
    const client = jupyterClient({
      path: path2,
      project_id,
      client: client2,
    });
    const iter = await client.run([{ id: "cell-a", input: "x" }], {
      run_id,
      waitForAck: false,
    });
    for await (const _batch of iter) {
      // wait for completion
    }
    const store = await openJupyterLiveRunStore({
      client: client1,
      project_id,
      path: path2,
    });
    const snapshot = getJupyterLiveRun(store, run_id);
    expect(snapshot).toBeDefined();
    const text = (snapshot?.batches ?? [])
      .flatMap((batch) => batch.mesgs)
      .filter((mesg) => mesg.msg_type === "stream")
      .map((mesg) => mesg.content?.text ?? "")
      .join("");
    const numbers = text
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .map((x) => parseInt(x, 10));
    expect(numbers.length).toBeGreaterThan(0);
    expect(numbers).toEqual(Array.from({ length: 200 }, (_, i) => i));
    client.close();
  });

  it("canonicalizes live-run keys and subjects for syncdb callers", async () => {
    const ipynb = "coalesce-path.ipynb";
    const run_id = "coalesce-path-1";
    const sync = syncdbPath(ipynb);
    expect(
      jupyterLiveRunKey({
        path: sync,
        run_id,
      }),
    ).toBe(
      jupyterLiveRunKey({
        path: ipynb,
        run_id,
      }),
    );
    expect(
      jupyterLiveRunSubject({
        project_id,
        path: sync,
      }),
    ).toBe(
      jupyterLiveRunSubject({
        project_id,
        path: ipynb,
      }),
    );
  });

  it("cleans up", () => {
    server.close();
    client.close();
  });
});

describe("rapid rerun drops stale run output by run_id", () => {
  let client1, client2;
  it("create two clients", async () => {
    client1 = connect();
    client2 = connect();
  });

  const path = "rapid.ipynb";
  const project_id = uuid();
  let server;

  it("create jupyter code run server with delayed output", () => {
    async function run({ cells }) {
      async function* runner() {
        for (let i = 0; i < 40; i++) {
          await delay(4);
          yield {
            id: cells[0].id,
            msg_type: "stream",
            content: { name: "stdout", text: `${i} ` },
          };
        }
      }
      return runner();
    }

    server = jupyterServer({
      client: client1,
      project_id,
      run,
      getKernelStatus,
    });
  });

  let client;
  it("second run receives only its own run_id output", async () => {
    client = jupyterClient({
      path,
      project_id,
      client: client2,
    });

    await client.run([{ id: "cell-a", input: "x" }], {
      run_id: "rapid-1",
      waitForAck: false,
    });
    await delay(25);
    const iter2 = await client.run([{ id: "cell-a", input: "x" }], {
      run_id: "rapid-2",
      waitForAck: false,
    });
    const outputs: any[] = [];
    for await (const batch of iter2) {
      outputs.push(...batch);
    }
    expect(outputs.length).toBeGreaterThan(0);
    expect(new Set(outputs.map((x) => x.run_id))).toEqual(new Set(["rapid-2"]));
  });

  it("cleans up", () => {
    server.close();
    client.close();
  });
});

describe("direct iterator is not blocked on live replay publish", () => {
  let client1, client2;
  it("create two clients", async () => {
    client1 = connect();
    client2 = connect();
  });

  const path = "live-replay-stall.ipynb";
  const project_id = uuid();
  let server;
  let nullWrites = 0;

  it("create jupyter code run server", () => {
    async function run({ cells, run_id }) {
      async function* runner() {
        yield { msg_type: "run_start", lifecycle: "run_start", run_id };
        for (const { id } of cells) {
          yield { id, msg_type: "cell_start", lifecycle: "cell_start", run_id };
          yield {
            id,
            msg_type: "stream",
            content: { name: "stdout", text: "hello" },
          };
          yield { id, msg_type: "cell_done", lifecycle: "cell_done", run_id };
        }
        yield { msg_type: "run_done", lifecycle: "run_done", run_id };
      }
      return runner();
    }

    server = jupyterServer({
      client: client1,
      project_id,
      run,
      outputHandler: () => ({
        process() {},
        done() {},
      }),
      getKernelStatus,
    });
    server.once("connection", (socket) => {
      const origWrite = socket.write.bind(socket);
      socket.write = (data, opts) => {
        if (data == null) {
          nullWrites += 1;
        }
        return origWrite(data, opts);
      };
    });
  });

  let client;
  it("ends the direct iterator even if live replay publish hangs", async () => {
    const blockedSubject = jupyterLiveRunSubject({ project_id, path });
    const origPublish = client1.publish.bind(client1);
    client1.publish = (async (subject, data, opts) => {
      if (subject === blockedSubject) {
        return await new Promise<void>(() => {});
      }
      return await origPublish(subject, data, opts);
    }) as any;

    client = jupyterClient({
      path,
      project_id,
      client: client2,
    });
    try {
      const outputs: any[] = [];
      const iter = await client.run([{ id: "cell-a", input: "x" }], {
        run_id: "live-replay-stall-1",
      });
      const completed = await Promise.race([
        (async () => {
          for await (const batch of iter) {
            outputs.push(...batch);
          }
          return true;
        })(),
        delay(500).then(() => false),
      ]);
      expect(nullWrites).toBe(1);
      expect(completed).toBe(true);
      const lifecycle = outputs
        .map((x) => x.lifecycle ?? x.msg_type)
        .filter((x) => typeof x === "string");
      expect(lifecycle).toEqual(
        expect.arrayContaining([
          "run_start",
          "cell_start",
          "cell_done",
          "run_done",
        ]),
      );
    } finally {
      client1.publish = origPublish;
    }
  });

  it("cleans up", () => {
    server.close();
    client.close();
  });
});

describe("lifecycle messages are explicit and survive limit/disconnect flows", () => {
  let client1, client2;
  it("create two clients", async () => {
    client1 = connect();
    client2 = connect();
  });

  const path = "lifecycle.ipynb";
  const project_id = uuid();
  let server;
  let handler: any = null;

  it("create jupyter code run server that emits explicit lifecycle messages", () => {
    async function run({ cells, run_id }) {
      async function* runner() {
        yield { msg_type: "run_start", lifecycle: "run_start", run_id };
        for (const { id } of cells) {
          yield { id, msg_type: "cell_start", lifecycle: "cell_start", run_id };
          for (let i = 0; i < 6; i++) {
            yield {
              id,
              msg_type: "stream",
              content: { name: "stdout", text: `${i} ` },
            };
            await delay(5);
          }
          yield { id, msg_type: "cell_done", lifecycle: "cell_done", run_id };
        }
        yield { msg_type: "run_done", lifecycle: "run_done", run_id };
      }
      return runner();
    }

    class OutputHandler {
      messages: any[] = [];
      process = (mesg: any) => {
        this.messages.push(mesg);
      };
      done = () => {
        this.messages.push({ done: true });
      };
    }

    function outputHandler({ path: path0 }) {
      if (path0 != path) {
        throw Error(`path must be ${path}`);
      }
      handler = new OutputHandler();
      return handler;
    }

    server = jupyterServer({
      client: client1,
      project_id,
      run,
      outputHandler,
      getKernelStatus,
    });
  });

  let client;
  it("lifecycle events are delivered even when output limit is exceeded", async () => {
    client = jupyterClient({
      path,
      project_id,
      client: client2,
    });
    const outputs: any[] = [];
    const iter = await client.run([{ id: "cell-a", input: "x" }], {
      run_id: "life-1",
      limit: 2,
    });
    for await (const batch of iter) {
      outputs.push(...batch);
    }
    const lifecycle = outputs
      .map((x) => x.lifecycle ?? x.msg_type)
      .filter((x) => typeof x == "string");
    expect(lifecycle).toEqual(
      expect.arrayContaining([
        "run_start",
        "cell_start",
        "cell_done",
        "run_done",
      ]),
    );
    const streamIndex = outputs.findIndex((x) => x.msg_type === "stream");
    const cellDoneIndex = outputs.findIndex(
      (x) => (x.lifecycle ?? x.msg_type) === "cell_done",
    );
    expect(streamIndex).toBeGreaterThanOrEqual(0);
    expect(cellDoneIndex).toBeGreaterThan(streamIndex);
  });

  it("lifecycle events keep fallback output handler state consistent after disconnect", async () => {
    await client.run([{ id: "cell-b", input: "x" }], {
      run_id: "life-2",
      waitForAck: false,
    });
    await delay(20);
    client.close();
    await wait({
      until: () => handler?.messages?.some((m) => m?.done),
    });
    const messages = withoutRunId(handler.messages);
    expect(messages).toContainEqual(
      expect.objectContaining({ id: "cell-b", done: true }),
    );
    expect(messages).toContainEqual({ done: true });
  });

  it("cleans up", () => {
    server.close();
    client.close();
  });
});

it("delivers the truncation notice even after the display message limit", async () => {
  const conat = connect();
  const project_id = uuid();
  const notice = {
    id: "cell",
    msg_type: "stream",
    output_truncated: true,
    content: { name: "stderr", text: "Output truncated" },
  };
  const server = jupyterServer({
    client: conat,
    project_id,
    getKernelStatus,
    run: async () =>
      (async function* () {
        yield {
          id: "cell",
          msg_type: "stream",
          content: { name: "stdout", text: "first" },
        };
        yield notice;
        yield { id: "cell", lifecycle: "cell_done" as const };
      })(),
  });
  const client = jupyterClient({
    client: conat,
    project_id,
    path: "limit.ipynb",
  });
  try {
    const messages: any[] = [];
    for await (const batch of await client.run([{ id: "cell", input: "" }], {
      limit: 1,
    }))
      messages.push(...batch);
    expect(
      messages.some(
        (m) => m.output_truncated && m.content.text === "Output truncated",
      ),
    ).toBe(true);
    expect(messages.at(-1).lifecycle).toBe("cell_done");
  } finally {
    client.close();
    server.close();
    conat.close();
  }
});

describe("the limit on output messages when running several cells", () => {
  const result = (id: string, text: string) => ({
    id,
    msg_type: "execute_result",
    content: { data: { "text/plain": text } },
  });
  const stream = (id: string, text: string) => ({
    id,
    msg_type: "stream",
    content: { name: "stdout", text },
  });

  async function runCells(output: any[], limit: number) {
    const conat = connect();
    const project_id = uuid();
    const server = jupyterServer({
      client: conat,
      project_id,
      getKernelStatus,
      run: async () =>
        (async function* () {
          yield* structuredClone(output);
        })(),
    });
    const client = jupyterClient({
      client: conat,
      project_id,
      path: "several.ipynb",
    });
    const ids = Array.from(new Set(output.map(({ id }) => id)));
    try {
      const mesgs: any[] = [];
      for await (const batch of await client.run(
        ids.map((id) => ({ id, input: "" })),
        { limit },
      )) {
        mesgs.push(...batch);
      }
      const more: { [id: string]: any[] } = {};
      for (const id of ids) {
        more[id] = withoutRunId(await client.moreOutput(id));
      }
      return { mesgs: withoutRunId(mesgs), more };
    } finally {
      client.close();
      server.close();
      conat.close();
    }
  }

  it("is for each cell, so many cells with a little output are all shown", async () => {
    const output = Array.from({ length: 120 }, (_, i) =>
      result(`cell-${i}`, `${i}`),
    );
    const { mesgs } = await runCells(output, 5);
    expect(mesgs).toEqual(output);
  });

  it("only holds back output of the cell that has too much", async () => {
    const long = Array.from({ length: 8 }, (_, i) => result("long", `${i}`));
    const after = [result("after", "a"), result("after", "b")];
    const { mesgs, more } = await runCells([...long, ...after], 5);
    expect(mesgs).toEqual([
      ...long.slice(0, 4),
      { id: "long", more_output: true },
      ...after,
    ]);
    expect(more).toEqual({ long: long.slice(4), after: [] });
  });

  it("keeps all text that is held back when a stream reaches the limit", async () => {
    const { mesgs, more } = await runCells(
      [
        result("cell", "first"),
        stream("cell", "a"),
        stream("cell", "b"),
        stream("cell", "c"),
      ],
      2,
    );
    expect(mesgs).toEqual([
      result("cell", "first"),
      { id: "cell", more_output: true },
    ]);
    expect(more.cell).toEqual([stream("cell", "abc")]);
  });
});

describe("connecting again in the middle of a run", () => {
  const result = (text: string) => ({
    id: "c",
    msg_type: "execute_result",
    content: { data: { "text/plain": text } },
  });
  const small = (name: string, n: number) =>
    Array.from({ length: n }, (_, i) => result(`${name}-${i}`));

  // The connection is lost when all output of the first part has arrived, and
  // the run goes on.  All that is received, with and after that connection:
  async function interrupted({
    before,
    after,
    pauseMs = 0,
    afterRun = false,
    liveRunLimits,
  }: {
    before: any[];
    after: any[];
    pauseMs?: number;
    // only connect again when the run is done
    afterRun?: boolean;
    liveRunLimits?: { maxBytes?: number; maxBatches?: number };
  }) {
    const conat1 = connect();
    const conat2 = connect();
    const project_id = uuid();
    const path = "reconnect.ipynb";
    const run_id = uuid();
    let goOn = () => {};
    const lost = new Promise<void>((resolve) => (goOn = resolve));
    let done = false;
    let runs = 0;
    const server = jupyterServer({
      client: conat1,
      project_id,
      getKernelStatus,
      outputHandler: () => ({ process: () => {}, done: () => {} }),
      liveRunLimits,
      run: async () => {
        runs += 1;
        return (async function* () {
          yield* structuredClone(before);
          await lost;
          for (const mesg of structuredClone(after)) {
            yield mesg;
            if (pauseMs) await delay(pauseMs);
          }
          done = true;
        })();
      },
    });
    const client = jupyterClient({ client: conat1, project_id, path });
    const fresh = jupyterClient({ client: conat2, project_id, path });
    const received: any[] = [];
    let pages = 0;
    try {
      const source = await client.run([{ id: "c", input: "" }], { run_id });
      for await (const batch of recoverRunOutput({
        source,
        runId: run_id,
        signal: new AbortController().signal,
        pollMs: 10,
        readPage: async (after_seq) => {
          if (afterRun) {
            await wait({ until: () => done });
            await delay(200);
          }
          pages += 1;
          return await fresh.getRun(run_id, { after_seq });
        },
      })) {
        received.push(...batch);
        if (received.length === before.length) {
          client.socket.close();
          goOn();
        }
      }
      return { received: withoutRunId(received), pages, runs };
    } finally {
      goOn();
      client.close();
      fresh.close();
      server.close();
      conat1.close();
      conat2.close();
    }
  }

  it("gives all output once, while the run still goes on", async () => {
    const before = small("before", 30);
    const after = small("after", 30);
    const { received, pages, runs } = await interrupted({
      before,
      after,
      pauseMs: 10,
    });
    expect(received).toEqual([...before, ...after]);
    expect(pages).toBeGreaterThan(1);
    expect(runs).toBe(1);
  });

  it("gives a single output that is larger than a page, and what is around it", async () => {
    const before = [result("a"), result("b".repeat(1_200_000)), result("c")];
    const after = [
      ...small("d", 3),
      result("é".repeat(1_500_000)),
      ...small("e", 3),
      result("f".repeat(2_000_000)),
    ];
    for (const afterRun of [false, true]) {
      const { received, runs } = await interrupted({ before, after, afterRun });
      expect(received.length).toBe(before.length + after.length);
      // (no toEqual with the large ones, since the message would be too long)
      expect(
        JSON.stringify(received) === JSON.stringify([...before, ...after]),
      ).toBe(true);
      expect(runs).toBe(1);
    }
  });

  it("gives many outputs that are too large together", async () => {
    const before = [result("a")];
    const after = Array.from({ length: 20 }, (_, i) =>
      result(`${i}`.padEnd(200_000, "x")),
    );
    const { received } = await interrupted({ before, after, afterRun: true });
    expect(received.length).toBe(21);
    expect(
      JSON.stringify(received) === JSON.stringify([...before, ...after]),
    ).toBe(true);
  });

  it("fails instead of leaving out output that is not kept anymore", async () => {
    const opts = {
      before: [result("a")],
      after: small("after", 6),
      pauseMs: 120,
      afterRun: true,
    };
    await expect(
      interrupted({ ...opts, liveRunLimits: { maxBatches: 2 } }),
    ).rejects.toMatchObject({
      code: "JUPYTER_RUN_RECOVERY_FAILED",
      cause: expect.objectContaining({
        message: expect.stringContaining("not kept anymore"),
      }),
    });
    // with enough room it is all there
    const { received } = await interrupted(opts);
    expect(received).toEqual([...opts.before, ...opts.after]);
  });
});

afterAll(after);
