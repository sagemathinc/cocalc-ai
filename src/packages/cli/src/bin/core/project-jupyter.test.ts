import assert from "node:assert/strict";
import test from "node:test";

import {
  JupyterLiveRunWriter,
  type JupyterLiveRunLimits,
  type JupyterLiveRunRecord,
} from "@cocalc/conat/project/jupyter/live-run";
import {
  createProjectJupyterOps,
  getUnseenJupyterLiveRunBatches,
  mapNotebookCellDetails,
  mapSyncDbNotebookCells,
  parseNotebookCells,
  selectJupyterLiveRunSnapshot,
  selectNotebookCellsOptional,
  selectNotebookCells,
} from "./project-jupyter";

test("parseNotebookCells preserves explicit ids and marks missing ids", () => {
  const cells = parseNotebookCells(
    JSON.stringify({
      cells: [
        { id: "code-1", cell_type: "code", source: ["print(2+3)\n"] },
        { cell_type: "markdown", source: "# Title\n" },
      ],
    }),
  );

  assert.equal(cells.length, 2);
  assert.deepEqual(cells[0], {
    id: "code-1",
    index: 0,
    cell_type: "code",
    input: "print(2+3)\n",
    preview: "print(2+3)",
    line_count: 2,
    generated_id: false,
  });
  assert.equal(cells[1].id, "__missing_cell_id__:1");
  assert.equal(cells[1].generated_id, true);
});

test("selectNotebookCells supports notebook-order all-code selection", () => {
  const cells = parseNotebookCells(
    JSON.stringify({
      cells: [
        { id: "m1", cell_type: "markdown", source: "intro" },
        { id: "c1", cell_type: "code", source: "a = 5" },
        { id: "c2", cell_type: "code", source: "a + 1" },
      ],
    }),
  );

  const selected = selectNotebookCells(cells, { allCode: true });

  assert.deepEqual(
    selected.map((cell) => cell.id),
    ["c1", "c2"],
  );
});

test("selectNotebookCells rejects non-code selections", () => {
  const cells = parseNotebookCells(
    JSON.stringify({
      cells: [{ id: "m1", cell_type: "markdown", source: "intro" }],
    }),
  );

  assert.throws(
    () => selectNotebookCells(cells, { cellIds: ["m1"] }),
    /selected cells must be code cells/,
  );
});

test("mapSyncDbNotebookCells orders by live notebook position", () => {
  const cells = mapSyncDbNotebookCells([
    { type: "cell", id: "c2", pos: 2, input: "b = 2" },
    { type: "cell", id: "m1", pos: 0, cell_type: "markdown", input: "# Title" },
    { type: "cell", id: "c1", pos: 1, input: "a = 1" },
  ]);

  assert.deepEqual(
    cells.map((cell) => ({
      id: cell.id,
      index: cell.index,
      cell_type: cell.cell_type,
    })),
    [
      { id: "m1", index: 0, cell_type: "markdown" },
      { id: "c1", index: 1, cell_type: "code" },
      { id: "c2", index: 2, cell_type: "code" },
    ],
  );
});

test("mapNotebookCellDetails preserves live output and metadata fields", () => {
  const cells = mapNotebookCellDetails([
    {
      type: "cell",
      id: "c1",
      pos: 1,
      input: "2 + 3",
      output: { "0": { text: "5\n" } },
      exec_count: 4,
      metadata: { tags: ["demo"] },
    },
  ]);

  assert.equal(cells.length, 1);
  assert.deepEqual(cells[0], {
    id: "c1",
    index: 0,
    cell_type: "code",
    input: "2 + 3",
    preview: "2 + 3",
    line_count: 1,
    generated_id: false,
    output: { "0": { text: "5\n" } },
    exec_count: 4,
    metadata: { tags: ["demo"] },
    has_output: true,
  });
});

test("selectNotebookCellsOptional defaults to all cells and supports indexes", () => {
  const cells = mapNotebookCellDetails([
    { type: "cell", id: "m1", pos: 0, cell_type: "markdown", input: "intro" },
    { type: "cell", id: "c1", pos: 1, input: "2 + 3" },
  ]);

  assert.deepEqual(
    selectNotebookCellsOptional(cells, {}).map((cell) => cell.id),
    ["m1", "c1"],
  );
  assert.deepEqual(
    selectNotebookCellsOptional(cells, { cellIndices: [1] }).map(
      (cell) => cell.id,
    ),
    ["c1"],
  );
});

test("selectJupyterLiveRunSnapshot prefers the newest active run", () => {
  const selected = selectJupyterLiveRunSnapshot({
    path: "/home/user/demo.ipynb",
    all: {
      a: {
        path: "/home/user/demo.ipynb",
        run_id: "done-old",
        updated_at_ms: 10,
        done: true,
        batches: [],
      },
      b: {
        path: "/home/user/demo.ipynb",
        run_id: "active-new",
        updated_at_ms: 20,
        done: false,
        batches: [],
      },
      c: {
        path: "/home/user/demo.ipynb",
        run_id: "active-old",
        updated_at_ms: 15,
        done: false,
        batches: [],
      },
    },
  });

  assert.equal(selected?.run_id, "active-new");
});

test("selectJupyterLiveRunSnapshot can target a specific run id", () => {
  const selected = selectJupyterLiveRunSnapshot({
    path: "/home/user/demo.ipynb",
    runId: "run-2",
    all: {
      a: {
        path: "/home/user/demo.ipynb",
        run_id: "run-1",
        updated_at_ms: 10,
        done: false,
        batches: [],
      },
      b: {
        path: "/home/user/demo.ipynb",
        run_id: "run-2",
        updated_at_ms: 11,
        done: true,
        batches: [],
      },
    },
  });

  assert.equal(selected?.run_id, "run-2");
});

// What the live view shows of a run. Before each look at the store, `next` lets
// the project write something, and returns which batches aren't here yet.
async function liveView({
  follow,
  next,
  limits,
}: {
  follow: boolean;
  next: (opts: {
    look: number;
    add: (...texts: string[]) => void;
    finish: () => void;
  }) => number[] | void;
  limits?: Partial<JupyterLiveRunLimits>;
}): Promise<string[]> {
  const path = "/home/user/demo.ipynb";
  const records: Record<string, JupyterLiveRunRecord> = {};
  const store = {
    set: (key: string, value: JupyterLiveRunRecord) => {
      records[key] = value;
    },
    delete: (key: string) => {
      delete records[key];
    },
    getAll: () => records,
    has: (key: string) => records[key] !== undefined,
    on: () => {},
  };
  const writer = new JupyterLiveRunWriter(store, { path, run_id: "r" }, limits);
  const add = (...texts: string[]) => {
    for (const text of texts) {
      writer.add([
        { id: "c", run_id: "r", msg_type: "stream", content: { text } },
      ]);
    }
  };
  let look = 0;
  const getAll = () => {
    const hidden = next({ look: ++look, add, finish: writer.finish }) ?? [];
    return Object.fromEntries(
      Object.entries(records).filter(
        ([_, record]) =>
          !("batch" in record) || !hidden.includes(record.batch?.seq ?? 0),
      ),
    );
  };
  const ops = createProjectJupyterOps({
    resolveProjectConatClient: async () => ({
      project: { project_id: "p", title: "" },
      client: { dkv: async () => ({ getAll, close: () => {} }) },
    }),
  } as any);
  const session = await ops.projectJupyterLiveRunSession({
    ctx: undefined,
    path,
    follow,
    pollMs: 1,
  });
  const shown: string[] = [];
  for await (const mesgs of session.iter) {
    for (const { content } of mesgs as any[]) {
      shown.push(content.name === "stderr" ? "MISSING" : content.text);
    }
  }
  return shown;
}

for (const follow of [true, false]) {
  test(`the live view keeps the order if a batch comes late (follow=${follow})`, async () => {
    const shown = await liveView({
      follow,
      next: ({ look, add, finish }) => {
        if (look === 1) {
          add("1", "2", "3");
          finish();
        }
        return look < 4 ? [2] : [];
      },
    });
    assert.deepEqual(shown, ["1", "2", "3"]);
  });

  test(`the live view ends, and says so, if a batch never comes (follow=${follow})`, async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
    const shown = await liveView({
      follow,
      next: ({ look, add, finish }) => {
        if (look === 1) {
          add("1", "2", "3");
          finish();
        }
        t.mock.timers.tick(1000);
        assert.ok(look < 20);
        return [2];
      },
    });
    assert.deepEqual(shown, ["1", "MISSING"]);
  });
}

test("the live view says that a batch is missing that was dropped before it came", async () => {
  const shown = await liveView({
    follow: true,
    limits: { maxBatches: 2 },
    next: ({ look, add, finish }) => {
      if (look === 1) {
        add("1", "2", "3");
        return [2];
      }
      add("4");
      finish();
    },
  });
  // (the first one is dropped before the first look)
  assert.deepEqual(shown, ["MISSING", "MISSING", "3", "4"]);
});

test("one look at a run that goes on shows what there is, and ends", async () => {
  const shown = await liveView({
    follow: false,
    next: ({ look, add }) => {
      assert.ok(look < 20);
      add(`${look}`);
      return look === 1 ? [1] : [];
    },
  });
  assert.deepEqual(shown, ["1"]);
});

test("one look at a run doesn't show later output instead of what was dropped", async () => {
  const shown = await liveView({
    follow: false,
    limits: { maxBatches: 2 },
    next: ({ look, add }) => {
      assert.ok(look < 20);
      if (look === 1) {
        add("1");
        return [1];
      }
      add("2", "3", "4");
    },
  });
  assert.deepEqual(shown, ["MISSING"]);
});

test("one look at a run of an older project shows all that there is", async () => {
  const batch = (seq: number) => ({
    ...{ path: "/home/user/demo.ipynb", run_id: "r", id: `r:${seq}`, seq },
    ...{ sent_at_ms: 1, mesgs: [{ content: { text: `${seq}` } }] },
  });
  const run = {
    ...{ path: "/home/user/demo.ipynb", run_id: "r", updated_at_ms: 1 },
    batches: [batch(1), batch(2)],
  };
  const ops = createProjectJupyterOps({
    resolveProjectConatClient: async () => ({
      project: { project_id: "p", title: "" },
      client: { dkv: async () => ({ getAll: () => ({ run }), close() {} }) },
    }),
  } as any);
  const { iter } = await ops.projectJupyterLiveRunSession({
    ctx: undefined,
    path: run.path,
    follow: false,
  });
  const shown: any[] = [];
  for await (const mesgs of iter) shown.push(...mesgs);
  assert.deepEqual(
    shown.map(({ content }) => content.text),
    ["1", "2"],
  );
});

test("getUnseenJupyterLiveRunBatches returns unseen batches in seq order", () => {
  const seen = new Set<string>(["run:2"]);
  const batches = getUnseenJupyterLiveRunBatches(
    {
      path: "/home/user/demo.ipynb",
      run_id: "run",
      updated_at_ms: 1,
      done: false,
      batches: [
        {
          path: "/home/user/demo.ipynb",
          run_id: "run",
          id: "run:3",
          seq: 3,
          sent_at_ms: 30,
          mesgs: [{ msg_type: "stream" }],
        },
        {
          path: "/home/user/demo.ipynb",
          run_id: "run",
          id: "run:1",
          seq: 1,
          sent_at_ms: 10,
          mesgs: [{ msg_type: "stream" }],
        },
        {
          path: "/home/user/demo.ipynb",
          run_id: "run",
          id: "run:2",
          seq: 2,
          sent_at_ms: 20,
          mesgs: [{ msg_type: "stream" }],
        },
      ],
    },
    seen,
  );

  assert.deepEqual(
    batches.map((batch) => batch.id),
    ["run:1", "run:3"],
  );
});
