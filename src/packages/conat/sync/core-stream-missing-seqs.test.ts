import { CoreStream, getCoreStreamDebugStats } from "./core-stream";
import { MissingSeqs } from "./missing-seqs";
import { DataEncoding, encode } from "@cocalc/conat/core/codec";

describe("MissingSeqs", () => {
  it("merges overlapping and adjacent ranges and counts seqs", () => {
    const m = new MissingSeqs();
    m.add(10, 20);
    m.add(21, 25); // adjacent
    m.add(5, 12); // overlapping
    m.add(40, 40);
    expect(m.list()).toEqual([
      [5, 25],
      [40, 40],
    ]);
    expect(m.size).toBe(22);
    expect(m.min()).toBe(5);
    expect(m.has(5)).toBe(true);
    expect(m.has(26)).toBe(false);
    expect(m.has(40)).toBe(true);
  });

  it("splits ranges on delete and keeps the count exact", () => {
    const m = new MissingSeqs();
    m.add(1, 100);
    m.delete(10, 19);
    m.delete(50);
    expect(m.list()).toEqual([
      [1, 9],
      [20, 49],
      [51, 100],
    ]);
    expect(m.size).toBe(9 + 30 + 50);
    m.delete(0, 1_000);
    expect(m.isEmpty()).toBe(true);
    expect(m.size).toBe(0);
    expect(m.min()).toBeUndefined();
  });

  it("agrees with a Set of single seqs over random adds and deletes", () => {
    let seed = 12345;
    const rnd = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed % n;
    };
    const m = new MissingSeqs();
    const model = new Set<number>();
    for (let step = 0; step < 2_000; step++) {
      const lo = rnd(60);
      const hi = lo + rnd(8);
      if (rnd(2) === 0) {
        m.add(lo, hi);
        for (let s = lo; s <= hi; s++) model.add(s);
      } else {
        m.delete(lo, hi);
        for (let s = lo; s <= hi; s++) model.delete(s);
      }
      expect(m.size).toBe(model.size);
      expect(m.min()).toBe(model.size ? Math.min(...model) : undefined);
      for (let s = -1; s <= 70; s++) {
        expect(m.has(s)).toBe(model.has(s));
      }
      // ranges are sorted, disjoint and not adjacent
      const list = m.list();
      for (let i = 1; i < list.length; i++) {
        expect(list[i][0]).toBeGreaterThan(list[i - 1][1] + 1);
      }
    }
  });

  it("adds a gap of a million seqs as one range", () => {
    const m = new MissingSeqs();
    m.add(2, 1_000_000);
    expect(m.rangeCount).toBe(1);
    expect(m.size).toBe(999_999);
  });
});

function createStream() {
  return new CoreStream({
    name: "missing-seqs-test",
    client: {
      state: "ready",
      recoveryScheduler: {
        registerResource: jest.fn(() => ({
          requestRecovery: jest.fn(),
          close: jest.fn(),
        })),
      },
    } as any,
  });
}

function stored(seq: number) {
  return {
    seq,
    time: 1_700_000_000_000 + seq,
    encoding: DataEncoding.MsgPack,
    raw: encode({ encoding: DataEncoding.MsgPack, mesg: { n: seq } }),
    headers: {},
  };
}

function range(lo: number, hi: number) {
  const out: ReturnType<typeof stored>[] = [];
  for (let s = lo; s <= hi; s++) out.push(stored(s));
  return out;
}

// what a live changefeed delivers
function live(stream: CoreStream, seqs: number[]) {
  (stream as any).processPersistentMessages(seqs.map(stored), {
    noEmit: true,
    noSeqCheck: false,
  });
}

function bootstrap(
  messages: ReturnType<typeof stored>[],
  info: {
    effective_start_seq?: number;
    oldest_retained_seq?: number;
    newest_retained_seq?: number;
  },
) {
  return {
    changefeed: jest.fn().mockResolvedValue({}),
    getAllWithInfo: jest.fn().mockResolvedValue({ messages, ...info }),
  };
}

const missing = (stream: CoreStream): MissingSeqs =>
  (stream as any).missingMessages;

describe("CoreStream missing seqs", () => {
  it("an empty load leaves no false gap before the first live message", async () => {
    const stream = createStream();
    (stream as any).persistClient = bootstrap([], {
      effective_start_seq: 1_000_001,
      oldest_retained_seq: 1,
      newest_retained_seq: 1_000_000,
    });
    await (stream as any).getAllFromPersist({ start_seq: 1_000_001 });
    expect(stream.receivedThroughSeq()).toBe(1_000_000);

    live(stream, [1_000_001]);
    expect(missing(stream).isEmpty()).toBe(true);
    expect(stream.receivedThroughSeq()).toBe(1_000_001);
  });

  it("a reply without bootstrap seq headers certifies no boundary", async () => {
    const stream = createStream();
    // no effective_start_seq (e.g. an older server): keep the old behaviour
    (stream as any).persistClient = bootstrap([], {});
    await (stream as any).getAllFromPersist({ start_seq: 500 });
    expect(stream.receivedThroughSeq()).toBe(0);
    // and a high first live seq is still recorded as ONE real missing range
    // (here across the 99,999/100,000 digit boundary)
    live(stream, [134_000]);
    expect(missing(stream).list()).toEqual([[1, 133_999]]);
    expect(missing(stream).rangeCount).toBe(1);
    expect(stream.receivedThroughSeq()).toBe(0);

    const stream2 = createStream();
    (stream2 as any).persistClient = bootstrap(range(7, 9), {});
    await (stream2 as any).getAllFromPersist({ start_seq: 7 });
    expect(stream2.receivedThroughSeq()).toBe(9);
  });

  it("a load starting after pruned history covers through its last message", async () => {
    const stream = createStream();
    (stream as any).persistClient = bootstrap(range(14, 19), {
      effective_start_seq: 14,
      oldest_retained_seq: 14,
      newest_retained_seq: 19,
    });
    await (stream as any).getAllFromPersist({ start_seq: 10 });
    expect(stream.receivedThroughSeq()).toBe(19);
    live(stream, [21]);
    expect(missing(stream).list()).toEqual([[20, 20]]);
    expect(stream.receivedThroughSeq()).toBe(19);
  });

  it("a sparse load (seqs deleted by keyed overwrites) is not a gap", async () => {
    const stream = createStream();
    // retained seqs 50, 53, 60: the others were overwritten and deleted
    (stream as any).persistClient = bootstrap([50, 53, 60].map(stored), {
      effective_start_seq: 50,
      oldest_retained_seq: 50,
      newest_retained_seq: 60,
    });
    await (stream as any).getAllFromPersist({ start_seq: 50 });
    expect(missing(stream).isEmpty()).toBe(true);
    expect(stream.receivedThroughSeq()).toBe(60);
  });

  it("a live jump of 10,000 seqs is one range and receivedThroughSeq stays O(1)", () => {
    const stream = createStream();
    (stream as any).processPersistentMessages(range(123_990, 124_000), {
      noEmit: true,
      noSeqCheck: true,
    });
    live(stream, [134_000]);
    expect(missing(stream).rangeCount).toBe(1);
    expect(missing(stream).size).toBe(9_999);
    expect(stream.receivedThroughSeq()).toBe(124_000);
    expect(stream.isReceivedSeq(124_500)).toBe(false);
    expect(stream.isReceivedSeq(134_000)).toBe(true);

    // receivedThroughSeq reads only the smallest missing seq: it never walks
    // the missing ranges
    const m = missing(stream);
    const list = jest.spyOn(m, "list");
    const has = jest.spyOn(m, "has");
    for (let i = 0; i < 1_000; i++) stream.receivedThroughSeq();
    expect(list).not.toHaveBeenCalled();
    expect(has).not.toHaveBeenCalled();
  });

  it("a live jump of a million seqs does not hang", () => {
    const stream = createStream();
    live(stream, [1]);
    live(stream, [1_000_000]);
    expect(missing(stream).rangeCount).toBe(1);
    expect(missing(stream).size).toBe(999_998);
    expect(stream.receivedThroughSeq()).toBe(1);
  });

  it("recovery fetches exactly the hole, in bounded numeric requests, once", async () => {
    const stream = createStream();
    (stream as any).processPersistentMessages(range(123_990, 124_000), {
      noEmit: true,
      noSeqCheck: true,
    });
    live(stream, [134_000]);
    const rawBefore = (stream as any).raw.length;
    const calls: { start_seq: number; end_seq: number }[] = [];
    let returned = 0;
    (stream as any).persistClient = {
      getAll: jest.fn(async ({ start_seq, end_seq }) => {
        calls.push({ start_seq, end_seq });
        // sparse: only every third seq still exists
        const out = range(start_seq, end_seq).filter((m) => m.seq % 3 === 0);
        returned += out.length;
        return out;
      }),
    };
    const stepsBefore = getCoreStreamDebugStats().insertSearchSteps;
    await (stream as any).getAllMissingMessages({ retry: false });
    const steps = getCoreStreamDebugStats().insertSearchSteps - stepsBefore;

    // each recovered (older) message is placed by binary search: at most
    // ceil(log2(n + 1)) probes each, not a scan of everything before it
    const n = (stream as any).raw.length;
    expect(steps).toBeLessThanOrEqual(returned * Math.ceil(Math.log2(n + 1)));
    expect(calls[0].start_seq).toBe(124_001);
    expect(calls[calls.length - 1].end_seq).toBe(133_999);
    for (const c of calls) {
      expect(c.end_seq - c.start_seq + 1).toBeLessThanOrEqual(1_000);
      expect(c.start_seq).toBeGreaterThanOrEqual(124_001);
      expect(c.end_seq).toBeLessThanOrEqual(133_999);
    }
    // contiguous, no overlap: each seq requested exactly once
    for (let i = 1; i < calls.length; i++) {
      expect(calls[i].start_seq).toBe(calls[i - 1].end_seq + 1);
    }
    // each recovered message is retained once (no duplicate fetch)
    expect((stream as any).raw.length - rawBefore).toBe(returned);
    expect(missing(stream).isEmpty()).toBe(true);
    expect(stream.receivedThroughSeq()).toBe(134_000);
  });

  it("a hole across a digit-count boundary is fetched numerically (9..10)", async () => {
    const stream = createStream();
    live(stream, [1, 2, 3, 4, 5, 6, 7, 8]);
    live(stream, [11]);
    expect(missing(stream).list()).toEqual([[9, 10]]);
    const getAll = jest.fn(async () => []); // both were deleted
    (stream as any).persistClient = { getAll };
    await (stream as any).getAllMissingMessages({ retry: false });
    expect(getAll).toHaveBeenCalledTimes(1);
    expect(getAll).toHaveBeenCalledWith({ start_seq: 9, end_seq: 10 });
    expect(missing(stream).isEmpty()).toBe(true);
    expect(stream.receivedThroughSeq()).toBe(11);
  });

  it("when a later batch fails, only the batches that succeeded are cleared", async () => {
    const stream = createStream();
    live(stream, [1]);
    live(stream, [2_502]); // hole 2..2501: three requests of at most 1,000
    let call = 0;
    (stream as any).persistClient = {
      getAll: jest.fn(async ({ start_seq, end_seq }) => {
        call += 1;
        if (call === 2) throw new Error("timeout");
        return range(start_seq, end_seq);
      }),
    };
    await expect(
      (stream as any).getAllMissingMessages({ retry: false }),
    ).rejects.toThrow("timeout");
    expect(missing(stream).list()).toEqual([[1_002, 2_501]]);
    expect(stream.receivedThroughSeq()).toBe(1_001);
  });

  it("a late live delivery leaves the missing set at once and is not fetched again", async () => {
    const stream = createStream();
    live(stream, [1]);
    live(stream, [5]); // 2..4 missing
    live(stream, [3]); // arrives late
    expect(missing(stream).list()).toEqual([
      [2, 2],
      [4, 4],
    ]);
    const getAll = jest.fn(async ({ start_seq, end_seq }) =>
      range(start_seq, end_seq),
    );
    (stream as any).persistClient = { getAll };
    await (stream as any).getAllMissingMessages({ retry: false });
    expect(getAll.mock.calls.map((c) => c[0])).toEqual([
      { start_seq: 2, end_seq: 2 },
      { start_seq: 4, end_seq: 4 },
    ]);
    expect(missing(stream).isEmpty()).toBe(true);
    expect((stream as any).raw.map((r) => r.seq)).toEqual([1, 2, 3, 4, 5]);
  });

  it("a server delete of missing seqs marks them gone", () => {
    const stream = createStream();
    live(stream, [1]);
    live(stream, [11]); // 2..10 missing
    (stream as any).processPersistentDelete(
      { op: "delete", seqs: [6], through: 3 },
      { noEmit: true },
    );
    expect(missing(stream).list()).toEqual([
      [4, 5],
      [7, 10],
    ]);
    expect(stream.receivedThroughSeq()).toBe(3);
  });

  it("a failed recovery request marks nothing received", async () => {
    const stream = createStream();
    live(stream, [1]);
    live(stream, [5]);
    (stream as any).persistClient = {
      getAll: jest.fn(async () => {
        throw new Error("timeout");
      }),
    };
    await expect(
      (stream as any).getAllMissingMessages({ retry: false }),
    ).rejects.toThrow("timeout");
    expect(missing(stream).list()).toEqual([[2, 4]]);
    expect(stream.receivedThroughSeq()).toBe(1);
  });
});
