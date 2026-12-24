/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { DataEncoding, decode } from "../../core/codec";
import {
  getJupyterLiveRun,
  jupyterLiveRunKey,
  jupyterLiveRunPage,
  jupyterLiveRuns,
  JupyterLiveRunWriter,
  pruneJupyterLiveRuns,
  splitJupyterLiveRunMessages,
} from "./live-run";

const path = "a.ipynb";
const runKey = (run_id: string) => jupyterLiveRunKey({ path, run_id });

function memoryStore() {
  const records: { [key: string]: any } = {};
  const writes: string[] = [];
  return {
    records,
    writes,
    getAll: () => ({ ...records }),
    set: (key: string, value: any) => {
      writes.push(key);
      records[key] = value;
    },
    delete: (key: string) => {
      delete records[key];
    },
    deleteMany: async (keys: string[]) => {
      for (const key of keys) delete records[key];
    },
  };
}

const text = (s: string) => ({ id: "c", run_id: "r", content: { text: s } });
const seqs = (run: any) => run.batches.map(({ seq }) => seq);

function write(n: number, limits?: object, run_id = "r") {
  const store = memoryStore();
  const writer = new JupyterLiveRunWriter(store, { path, run_id }, limits);
  for (let i = 1; i <= n; i++) writer.add([text(`${i}`)]);
  return { store, writer };
}

afterEach(() => jest.useRealTimers());

describe("the records of a run", () => {
  it("write each batch once", () => {
    const { store, writer } = write(5);
    writer.finish();
    const batches = store.writes.filter((key) => key !== runKey("r"));
    expect(batches.length).toBe(5);
    expect(new Set(batches).size).toBe(5);
    expect(JSON.stringify(store.records[runKey("r")])).not.toContain("text");
    const run = getJupyterLiveRun(store, "r")!;
    expect(seqs(run)).toEqual([1, 2, 3, 4, 5]);
    expect(run).toMatchObject({ path, done: true, first_seq: 1 });
  });

  it("aren't done before all batches are here", () => {
    const { store, writer } = write(3);
    writer.finish();
    delete store.records[`${runKey("r")}\n3`];
    const run = getJupyterLiveRun(store, "r")!;
    expect(run.done).toBe(false);
    expect(jupyterLiveRunPage(run)).toMatchObject({
      next_seq: 2,
      has_more: false,
      done: false,
    });
  });

  it("can have batches that come in another order: no page skips one", () => {
    const { store } = write(3);
    delete store.records[`${runKey("r")}\n2`];
    const run = getJupyterLiveRun(store, "r")!;
    expect(seqs(run)).toEqual([1, 3]);
    expect(seqs(jupyterLiveRunPage(run))).toEqual([1]);
    expect(seqs(jupyterLiveRunPage(run, 1))).toEqual([]);
  });

  it("of an older project are one record", () => {
    const old = {
      path,
      run_id: "r",
      batches: [
        { path, run_id: "r", id: "r:1", seq: 1, mesgs: [], sent_at_ms: 1 },
      ],
      updated_at_ms: 1,
      done: true,
    };
    expect(jupyterLiveRuns({ [runKey("r")]: old })).toEqual([old]);
  });

  it("are read by an older page: the batches of all records of the run", () => {
    const { store } = write(3);
    const all: any[] = Object.values(store.records);
    expect(all.every((x) => x.run_id === "r" && Array.isArray(x.batches))).toBe(
      true,
    );
    expect(all.flatMap(seqs).sort()).toEqual([1, 2, 3]);
    // only one of them says that it still runs
    expect(all.filter(({ done }) => !done).length).toBe(1);
  });

  it("without a head are no run", () => {
    const { store } = write(3);
    delete store.records[runKey("r")];
    expect(jupyterLiveRuns(store.records)).toEqual([]);
  });

  it("are all deleted in the end", async () => {
    const { store, writer } = write(450);
    await writer.remove();
    expect(store.records).toEqual({});
  });
});

describe("what is kept of a run", () => {
  it("is bounded by the number of batches: the oldest are dropped", () => {
    const { store } = write(10, { maxBatches: 3 });
    expect(Object.keys(store.records).length).toBe(4);
    const run = getJupyterLiveRun(store, "r")!;
    expect(run.first_seq).toBe(8);
    expect(seqs(run)).toEqual([8, 9, 10]);
    // somebody who has everything before goes on
    expect(seqs(jupyterLiveRunPage(run, 7))).toEqual([8, 9, 10]);
    // and who hasn't is told
    expect(() => jupyterLiveRunPage(run, 6)).toThrow("not kept anymore");
  });

  it("is bounded by size, also if one batch is too large", () => {
    const { store, writer } = write(3, { maxBytes: 1000 });
    writer.add([text("x".repeat(700))]);
    expect(seqs(getJupyterLiveRun(store, "r"))).toContain(4);
    writer.add([text("x".repeat(700))]);
    expect(seqs(getJupyterLiveRun(store, "r"))).toEqual([5]);
    writer.add([text("x".repeat(2000))]);
    expect(Object.keys(store.records)).toEqual([runKey("r")]);
    const run = getJupyterLiveRun(store, "r")!;
    expect(run).toMatchObject({ first_seq: 7, batches: [] });
    expect(() => jupyterLiveRunPage(run, 5)).toThrow("not kept anymore");
    writer.add([text("more")]);
    writer.finish();
    expect(jupyterLiveRunPage(getJupyterLiveRun(store, "r")!, 6)).toMatchObject(
      { next_seq: 7, done: true, has_more: false },
    );
  });
});

describe("what is left of earlier runs", () => {
  it("is deleted, except what is active, recent or just done", async () => {
    jest.useFakeTimers({ now: 1_000_000_000 });
    const store = memoryStore();
    const start = (run_id: string) => {
      const writer = new JupyterLiveRunWriter(store, { path, run_id });
      writer.add([text(run_id)]);
      return writer;
    };
    start("left behind");
    start("active");
    start("headless");
    delete store.records[runKey("headless")];
    jest.advanceTimersByTime(10 * 60 * 1000);
    start("recent");
    start("done").finish();
    await pruneJupyterLiveRuns(store, (id) => id === "active");
    expect(jupyterLiveRuns(store.records).map((x) => x.run_id)).toEqual([
      "active",
      "recent",
      "done",
    ]);
    const ids = Object.values(store.records).map(({ run_id }) => run_id);
    expect(ids.sort()).toEqual([
      "active",
      "active",
      "done",
      "done",
      "recent",
      "recent",
    ]);
  });

  it("is bounded together: the newest runs stay", async () => {
    jest.useFakeTimers({ now: 1_000_000_000 });
    const store = memoryStore();
    for (const run_id of ["1", "2", "3", "4"]) {
      const writer = new JupyterLiveRunWriter(store, { path, run_id });
      writer.add([text("x".repeat(1000))]);
      writer.finish();
      jest.advanceTimersByTime(1000);
    }
    await pruneJupyterLiveRuns(store, () => false, { maxBytes: 2500 });
    expect(jupyterLiveRuns(store.records).map((x) => x.run_id)).toEqual([
      "3",
      "4",
    ]);
  });
});

it("splits a large batch between messages, and keeps their order", () => {
  const mesgs = Array.from({ length: 10 }, (_, i) =>
    text(`${i}`.padEnd(200_000, "x")),
  );
  const parts = splitJupyterLiveRunMessages(mesgs);
  expect(parts.length).toBeGreaterThan(3);
  expect(parts.flat()).toEqual(mesgs);
  expect(splitJupyterLiveRunMessages(mesgs.slice(0, 2))).toEqual([
    mesgs.slice(0, 2),
  ]);
  const large = [text("x".repeat(2_000_000))];
  expect(splitJupyterLiveRunMessages([...large, text("a")])).toEqual([
    large,
    [text("a")],
  ]);
});

it("gives a batch that is larger than a page in pieces", () => {
  const { store, writer } = write(1);
  const mesgs = [text("é".repeat(1_500_000))];
  const batch = writer.add(mesgs);
  writer.add([text("after")]);
  const run = getJupyterLiveRun(store, "r")!;
  expect(() => jupyterLiveRunPage(run, 1)).toThrow("exceeds response limit");
  // batches that fit come first
  expect(jupyterLiveRunPage(run, 0, 32, 0)).toMatchObject({
    next_seq: 1,
    has_more: true,
  });
  const pieces: Uint8Array[] = [];
  let offset = 0;
  while (true) {
    const page = jupyterLiveRunPage(run, 1, 32, offset);
    expect(page).toMatchObject({ batches: [], next_seq: 1, has_more: true });
    const { fragment } = page;
    expect(fragment).toMatchObject({ seq: 2, offset });
    pieces.push(fragment!.data);
    offset += fragment!.data.length;
    if (offset === fragment!.total) break;
  }
  expect(pieces.length).toBeGreaterThan(2);
  expect(
    decode({ encoding: DataEncoding.MsgPack, data: Buffer.concat(pieces) }),
  ).toEqual(batch);
  expect(() => jupyterLiveRunPage(run, 1, 32, offset)).toThrow("invalid");
  expect(() => jupyterLiveRunPage(run, 1, 32, -1)).toThrow("invalid");
});
