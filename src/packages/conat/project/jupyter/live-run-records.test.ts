/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { isEqual } from "lodash";
import { DataEncoding, decode, encode } from "../../core/codec";
import {
  forgetJupyterLiveRun,
  getJupyterLiveRun,
  JUPYTER_LIVE_RUN_LIMITS,
  jupyterLiveRunKey,
  jupyterLiveRunPage,
  jupyterLiveRuns,
  JupyterLiveRunWriter,
  pruneJupyterLiveRuns,
  splitJupyterLiveRunMessages,
} from "./live-run";

// (conat/persist/storage.ts, which can't be imported here)
const EPHEMERAL_MAX_BYTES = 64e6;

const path = "a.ipynb";
const runKey = (run_id: string) => jupyterLiveRunKey({ path, run_id });

function memoryStore() {
  const records: { [key: string]: any } = {};
  const writes: string[] = [];
  const ttls = new Map<string, number>();
  const listeners: ((change) => void)[] = [];
  return {
    records,
    writes,
    ttls,
    get: (key: string) => records[key],
    getAll: () => ({ ...records }),
    set: (key: string, value: any, opts?: { ttl?: number }) => {
      if (opts?.ttl) ttls.set(key, opts.ttl);
      writes.push(key);
      records[key] = value;
      for (const f of listeners) f({ key, value });
    },
    delete: (key: string) => {
      delete records[key];
      for (const f of listeners) f({ key, value: undefined });
    },
    has: (key: string) => records[key] !== undefined,
    on: (_event: string, f: (change) => void) => {
      listeners.push(f);
    },
    // the server starts again, and this wasn't saved yet
    lose: (unsaved: string[] = []) => {
      const lost = Object.keys(records).filter((key) => !unsaved.includes(key));
      for (const key of lost) delete records[key];
      for (const key of lost) {
        for (const f of listeners) f({ key, value: undefined });
      }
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

const headKey = (run_id: string) => `${runKey(run_id)}\nhead`;
const batchKey = (seq: number, run_id = "r") => `${runKey(run_id)}\n${seq}`;
const batchKeys = (store) =>
  Object.keys(store.records).filter((key) => store.records[key].batch != null);

describe("the records of a run", () => {
  it("write each batch once", () => {
    const { store, writer } = write(5);
    writer.finish();
    const written = store.writes.filter((key) => /\d$/.test(key));
    expect(written).toEqual([1, 2, 3, 4, 5].map((seq) => batchKey(seq)));
    expect(JSON.stringify(store.records[headKey("r")])).not.toContain("text");
    const run = getJupyterLiveRun(store, "r")!;
    expect(seqs(run)).toEqual([1, 2, 3, 4, 5]);
    expect(run).toMatchObject({ path, done: true, first_seq: 1, last_seq: 5 });
  });

  it("aren't done before all batches are here", () => {
    const { store, writer } = write(3);
    writer.finish();
    delete store.records[batchKey(3)];
    const run = getJupyterLiveRun(store, "r")!;
    expect(run).toMatchObject({ done: false, ended: true, last_seq: 3 });
    expect(jupyterLiveRunPage(run)).toMatchObject({
      next_seq: 2,
      has_more: false,
      done: false,
    });
  });

  it("can have batches that come in another order: none is skipped", () => {
    const { store } = write(3);
    const second = store.records[batchKey(2)];
    delete store.records[batchKey(2)];
    expect(seqs(getJupyterLiveRun(store, "r"))).toEqual([1]);
    store.records[batchKey(2)] = second;
    expect(seqs(getJupyterLiveRun(store, "r"))).toEqual([1, 2, 3]);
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

  it("without a head are no run", () => {
    const { store } = write(3);
    delete store.records[headKey("r")];
    expect(jupyterLiveRuns(store.records)).toEqual([]);
  });

  it("are forgotten for new and older readers when a page says so", () => {
    const { store, writer } = write(3);
    writer.finish();
    forgetJupyterLiveRun(store, { path, run_id: "r" });
    expect(jupyterLiveRuns(store.records)).toEqual([]);
    expect(store.records[runKey("r")]).toBeUndefined();
  });

  it("are gone for everybody at once, and deleted in the end", async () => {
    jest.useFakeTimers();
    const { store, writer } = write(250);
    const removed = writer.remove();
    expect(jupyterLiveRuns(store.records)).toEqual([]);
    expect(store.records[runKey("r")]).toBeUndefined();
    // in steps, since each is a change in every page
    expect(batchKeys(store).length).toBe(150);
    await jest.advanceTimersByTimeAsync(1000);
    await removed;
    expect(batchKeys(store)).toEqual([]);
    // what is left of them expires by itself
    expect(Object.values(store.records).every((x) => isEqual(x, {}))).toBe(
      true,
    );
    expect(store.ttls.size).toBe(250);
  });

  it("of another run are left alone if the store is lost meanwhile and starts again", async () => {
    jest.useFakeTimers();
    const { store, writer } = write(250);
    const removed = writer.remove();
    // (it is paused after the first step)
    for (const key in store.records) delete store.records[key];
    const next = new JupyterLiveRunWriter(store, { path, run_id: "s" });
    for (let i = 1; i <= 250; i++) next.add([text(`${i}`)]);
    next.finish();
    await jest.advanceTimersByTimeAsync(1000);
    await removed;
    expect(getJupyterLiveRun(store, "s")).toMatchObject({ done: true });
    expect(getJupyterLiveRun(store, "s")!.batches.length).toBe(250);
  });
});

describe("a run that goes on when the store is lost", () => {
  const older = (store) => store.records[runKey("r")];

  const from = (first: number, n: number) =>
    Array.from({ length: n }, (_, i) => first + i);
  const texts = (run: any) => run.batches.map((x) => x.mesgs[0].content.text);

  it("is written again if it isn't too large, each batch once", () => {
    const { store, writer } = write(50);
    const before = getJupyterLiveRun(store, "r")!.batches;
    // (this server doesn't tell)
    for (const key in store.records) delete store.records[key];
    store.writes.length = 0;
    for (let i = 51; i <= 60; i++) writer.add([text(`${i}`)]);
    const run = getJupyterLiveRun(store, "r")!;
    expect(run).toMatchObject({ first_seq: 1, last_seq: 60, done: false });
    expect(texts(run)).toEqual(from(1, 60).map((i) => `${i}`));
    // the same ones, so nobody shows them twice
    expect(run.batches.slice(0, 50)).toEqual(before);
    for (const seq of from(1, 60)) {
      expect(store.writes.filter((key) => key === batchKey(seq)).length).toBe(
        1,
      );
    }
    expect(seqs(jupyterLiveRunPage(run, 50))).toEqual(from(51, 10));
    writer.finish();
    expect(getJupyterLiveRun(store, "r")).toMatchObject({ done: true });
    expect(older(store)).toMatchObject({ done: true });
    expect(older(store).batches.length).toBe(60);
  });

  it("is written again also if there is no more output", async () => {
    const { store, writer } = write(50);
    store.lose();
    await Promise.resolve();
    const run = getJupyterLiveRun(store, "r")!;
    expect(run).toMatchObject({ first_seq: 1, last_seq: 50, done: false });
    expect(seqs(run)).toEqual(from(1, 50));
    expect(older(store).batches.length).toBe(50);
    writer.finish();
    expect(getJupyterLiveRun(store, "r")).toMatchObject({ done: true });
  });

  it("only gets again what is lost", async () => {
    const { store } = write(50);
    store.writes.length = 0;
    store.lose([headKey("r"), batchKey(49), batchKey(50)]);
    await Promise.resolve();
    expect(seqs(getJupyterLiveRun(store, "r"))).toEqual(from(1, 50));
    expect(store.writes).not.toContain(batchKey(49));
  });

  it("is complete if it is lost again while it is written again", async () => {
    const { store, writer } = write(50);
    store.lose([batchKey(49), batchKey(50)]);
    await Promise.resolve();
    // these two were saved in between, and the others were not yet
    store.lose([
      headKey("r"),
      runKey("r"),
      ...from(1, 48).map((i) => batchKey(i)),
    ]);
    await Promise.resolve();
    expect(seqs(getJupyterLiveRun(store, "r"))).toEqual(from(1, 50));
    // and the other way round
    store.lose(from(20, 31).map((i) => batchKey(i)));
    store.lose([headKey("r")]);
    writer.add([text("51")]);
    await Promise.resolve();
    expect(seqs(getJupyterLiveRun(store, "r"))).toEqual(from(1, 51));
  });

  it("is there again at once if no batch is lost", async () => {
    // (0: there is no output yet)
    for (const n of [0, 3]) {
      const { store } = write(n);
      const batches = from(1, n).map((i) => batchKey(i));
      for (const unsaved of [[], [headKey("r")], [runKey("r")]]) {
        store.lose([...batches, ...unsaved]);
        await Promise.resolve();
        const run = getJupyterLiveRun(store, "r")!;
        expect(run).toMatchObject({ first_seq: 1, last_seq: n, done: false });
        expect(seqs(run)).toEqual(from(1, n));
        expect(older(store).batches.length).toBe(n);
      }
    }
  });

  it("only comes back with more output if a page removed it because it hangs", async () => {
    // (the writer looks at what is lost in a microtask)
    jest.useFakeTimers({ doNotFake: ["queueMicrotask"] });
    const { store, writer } = write(3);
    await jest.advanceTimersByTimeAsync(10_000);
    forgetJupyterLiveRun(store, { path, run_id: "r" });
    await Promise.resolve();
    expect(getJupyterLiveRun(store, "r")).toBeUndefined();
    expect(older(store)).toBeUndefined();
    writer.add([text("4")]);
    expect(seqs(getJupyterLiveRun(store, "r"))).toEqual(from(1, 4));
    expect(older(store).batches.length).toBe(4);
  });

  it("says what is missing if it is too large to be written again", async () => {
    const { store, writer } = write(600);
    store.lose([headKey("r"), batchKey(599), batchKey(600)]);
    await Promise.resolve();
    let run = getJupyterLiveRun(store, "r")!;
    expect(run).toMatchObject({ first_seq: 599, last_seq: 600, done: false });
    expect(seqs(run)).toEqual([599, 600]);
    store.lose();
    await Promise.resolve();
    run = getJupyterLiveRun(store, "r")!;
    expect(run).toMatchObject({ first_seq: 601, last_seq: 600, batches: [] });
    writer.add([text("601")]);
    run = getJupyterLiveRun(store, "r")!;
    // who has all before goes on, and who hasn't is told
    expect(seqs(jupyterLiveRunPage(run, 600))).toEqual([601]);
    expect(() => jupyterLiveRunPage(run, 0)).toThrow("not kept anymore");
    writer.finish();
    expect(getJupyterLiveRun(store, "r")).toMatchObject({ done: true });
  });

  it("is right for older readers also after what they get at most", async () => {
    const { store, writer } = write(600);
    store.lose();
    await Promise.resolve();
    expect(older(store)).toMatchObject({ done: false });
    expect(older(store).batches.length).toBe(500);
    writer.finish();
    expect(older(store)).toMatchObject({ done: true });
    expect(older(store).batches.length).toBe(501);
  });

  it("isn't written again after its end if older readers don't have all", async () => {
    const { store, writer } = write(501);
    writer.finish();
    // 500, and that there is more: with the number of the one that is left out
    const more = older(store).batches[500];
    expect(more).toMatchObject({ seq: 501, mesgs: [{ more_output: true }] });
    store.lose();
    await Promise.resolve();
    const run = getJupyterLiveRun(store, "r")!;
    expect(run).toMatchObject({ first_seq: 502, last_seq: 501, batches: [] });
    expect(batchKeys(store)).toEqual([]);
    expect(() => jupyterLiveRunPage(run, 0)).toThrow("not kept anymore");
    expect(older(store)).toMatchObject({ done: true });
    expect(older(store).batches.length).toBe(501);
  });

  it("keeps each batch as it comes back from the store", () => {
    // otherwise the real store never says that it is lost
    const { store, writer } = write(0);
    const none = {
      content: undefined,
      metadata: undefined,
      buffers: undefined,
    };
    const batch = writer.add([
      { msg_type: "run_start", run_id: "r", ...none },
      { ...text("1"), metadata: undefined, buffers: [new Uint8Array([1, 2])] },
    ]);
    writer.finish();
    for (const value of [batch, ...Object.values(store.records)]) {
      const encoding = DataEncoding.MsgPack;
      const data = encode({ encoding, mesg: value });
      expect(isEqual(decode({ encoding, data }), value)).toBe(true);
    }
  });

  it("isn't written again after a page or the next run removed it", async () => {
    for (const byPage of [true, false]) {
      const { store, writer } = write(5);
      writer.finish();
      if (byPage) {
        forgetJupyterLiveRun(store, { path, run_id: "r" });
      } else {
        await pruneJupyterLiveRuns(store, () => false, { maxBatches: 1 });
      }
      await Promise.resolve();
      store.lose();
      await Promise.resolve();
      expect(store.records).toEqual({});
    }
  });

  it("isn't written again after it is removed", async () => {
    const { store, writer } = write(5);
    writer.finish();
    await writer.remove();
    store.lose();
    await Promise.resolve();
    expect(store.records).toEqual({});
  });

  it("isn't written again if it is removed right after it was lost", async () => {
    const { store, writer } = write(5);
    writer.finish();
    store.lose();
    await writer.remove();
    await Promise.resolve();
    expect(store.records).toEqual({});
    // and by the next run, in the same moment
    const next = write(5);
    next.writer.finish();
    next.store.lose([1, 2, 3].map((i) => batchKey(i)));
    await pruneJupyterLiveRuns(next.store, () => false);
    await Promise.resolve();
    expect(getJupyterLiveRun(next.store, "r")).toBeUndefined();
    expect(older(next.store)).toBeUndefined();
    expect(batchKeys(next.store)).toEqual([]);
  });
});

// Pages and command lines from before each batch had its own record. This is
// how they select what they show, copied from there.
describe("readers from before these records", () => {
  const olderPage = (all, hasContext = false) =>
    Object.values<any>(all).filter(
      (snapshot) =>
        snapshot?.path === path &&
        typeof snapshot?.run_id === "string" &&
        Array.isArray(snapshot?.batches) &&
        (snapshot?.done !== true || hasContext),
    );
  const olderCommandLine = (all, runId?: string) => {
    const snapshots = Object.values<any>(all).filter(
      (value) => value?.path === path,
    );
    if (runId) return snapshots.find(({ run_id }) => run_id === runId);
    const running = snapshots.filter(({ done }) => done !== true);
    const pool = running.length > 0 ? running : snapshots;
    pool.sort((left, right) => right.updated_at_ms - left.updated_at_ms);
    return pool[0];
  };

  beforeEach(() => jest.useFakeTimers({ now: 1_000_000_000 }));

  it("find exactly one record of the run, with its output, at once", () => {
    const { store, writer } = write(1);
    for (const all of [store.records, store.getAll()]) {
      expect(olderPage(all).map(seqs)).toEqual([[1]]);
      expect(olderPage(all, true).length).toBe(1);
      expect(seqs(olderCommandLine(all))).toEqual([1]);
      expect(seqs(olderCommandLine(all, "r"))).toEqual([1]);
    }
    writer.finish();
    expect(olderPage(store.records)).toEqual([]);
    expect(olderCommandLine(store.records)).toMatchObject({ done: true });
    // and it isn't a second run for the new ones
    expect(jupyterLiveRuns(store.records).length).toBe(1);
  });

  it("get what comes after a pause, but it isn't written for each batch", () => {
    const { store, writer } = write(0);
    const writes = () => store.writes.filter((key) => key === runKey("r"));
    for (let i = 0; i < 100; i++) writer.add([text("x".repeat(1000))]);
    expect(writes().length).toBeLessThan(5);
    jest.advanceTimersByTime(1000);
    expect(writes().length).toBeLessThan(6);
    expect(olderCommandLine(store.records).batches.length).toBe(100);
  });

  it("get at most 500 outputs, and are told that there is more", () => {
    const { store, writer } = write(600);
    writer.finish();
    const { batches, done } = olderCommandLine(store.records);
    expect(done).toBe(true);
    expect(batches.length).toBe(501);
    expect(batches[500]).toMatchObject({
      seq: 501,
      mesgs: [{ id: "c", run_id: "r", more_output: true }],
    });
    expect(seqs(getJupyterLiveRun(store, "r")).length).toBe(600);
  });
});

describe("what is kept of a run", () => {
  it("is bounded by the number of batches: the oldest are dropped", () => {
    const { store } = write(10, { maxBatches: 3 });
    expect(batchKeys(store).length).toBe(3);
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
    expect(batchKeys(store)).toEqual([]);
    const run = getJupyterLiveRun(store, "r")!;
    expect(run).toMatchObject({ first_seq: 7, batches: [] });
    expect(() => jupyterLiveRunPage(run, 5)).toThrow("not kept anymore");
    writer.add([text("more")]);
    writer.finish();
    expect(jupyterLiveRunPage(getJupyterLiveRun(store, "r")!, 6)).toMatchObject(
      { next_seq: 7, done: true, has_more: false },
    );
  });

  it("fits into a store in memory, together with what has ended", () => {
    const perRun = JUPYTER_LIVE_RUN_LIMITS.maxBytes + 4 * 1024 * 1024;
    expect(2 * perRun).toBeLessThan(EPHEMERAL_MAX_BYTES * 0.95);
  });
});

describe("what is left of earlier runs", () => {
  const ids = (store) => jupyterLiveRuns(store.records).map((x) => x.run_id);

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
    delete store.records[headKey("headless")];
    jest.advanceTimersByTime(10 * 60 * 1000);
    start("recent");
    start("done").finish();
    await pruneJupyterLiveRuns(store, (id) => id === "active");
    const left = ["active", "recent", "done"];
    expect(ids(store)).toEqual(left);
    expect(batchKeys(store)).toEqual(left.map((id) => batchKey(1, id)));
    for (const id of ["left behind", "headless"]) {
      expect(store.records[runKey(id)]).toBeUndefined();
    }
  });

  it("of an older project is deleted, too", async () => {
    jest.useFakeTimers({ now: 1_000_000_000 });
    const store = memoryStore();
    const old = (run_id: string, updated_at_ms: number, done: boolean) => {
      const batches: any[] = Array.from({ length: 3 }, (_, i) => ({
        ...{ path, run_id, seq: i + 1, id: `${run_id}:${i + 1}` },
        mesgs: [text("x")],
      }));
      store.records[runKey(run_id)] = {
        ...{ path, run_id, updated_at_ms, done, batches },
      };
    };
    old("left behind", 1, false);
    old("older", 2, true);
    old("done", 3, true);
    await pruneJupyterLiveRuns(store, () => false, { maxBatches: 5 });
    expect(ids(store)).toEqual(["done"]);
    await pruneJupyterLiveRuns(store, () => false, { maxBatches: 2 });
    expect(ids(store)).toEqual([]);
  });

  it("is bounded together: the newest runs stay", async () => {
    jest.useFakeTimers({ now: 1_000_000_000 });
    const store = memoryStore();
    for (const run_id of ["1", "2", "3", "4"]) {
      const writer = new JupyterLiveRunWriter(store, { path, run_id });
      writer.add([text("x".repeat(3 * 1024 * 1024))]);
      writer.finish();
      jest.advanceTimersByTime(10_000);
    }
    // 6 MB each with what is there for older readers, of 4 + 9 MB
    await pruneJupyterLiveRuns(store, () => false, {
      maxBytes: 9 * 1024 * 1024,
    });
    expect(ids(store)).toEqual(["3", "4"]);
  });

  it("includes a run that has just as many batches as are kept", async () => {
    jest.useFakeTimers({ now: 1_000_000_000 });
    const limits = { maxBatches: 5 };
    const { store, writer } = write(5, limits);
    writer.finish();
    await pruneJupyterLiveRuns(store, () => false, limits);
    expect(seqs(getJupyterLiveRun(store, "r"))).toEqual([1, 2, 3, 4, 5]);
    jest.advanceTimersByTime(1000);
    const next = new JupyterLiveRunWriter(store, { path, run_id: "s" }, limits);
    next.add([text("1")]);
    next.finish();
    await pruneJupyterLiveRuns(store, () => false, limits);
    expect(ids(store)).toEqual(["s"]);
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
