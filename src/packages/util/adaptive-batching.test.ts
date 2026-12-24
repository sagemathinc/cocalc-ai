import { createHook } from "node:async_hooks";

import { createAdaptiveAsyncBatcher } from "./adaptive-batching";

describe("adaptive async batcher", () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("flushes buffered items after the minimum delay", async () => {
    const published: string[][] = [];
    const batcher = createAdaptiveAsyncBatcher<string>({
      minDelayMs: 100,
      maxDelayMs: 1000,
      flush: async (items) => {
        published.push(items);
      },
    });

    batcher.add("a");
    batcher.add("b");

    await jest.advanceTimersByTimeAsync(99);
    expect(published).toEqual([]);

    await jest.advanceTimersByTimeAsync(1);
    expect(published).toEqual([["a", "b"]]);
    expect(batcher.snapshot().nextDelayMs).toBe(100);
  });

  it("flushes immediately when requested", async () => {
    const published: string[][] = [];
    const batcher = createAdaptiveAsyncBatcher<string>({
      minDelayMs: 100,
      maxDelayMs: 1000,
      flush: async (items) => {
        published.push(items);
      },
    });

    batcher.add("a");
    batcher.add("b", { flush: true });
    await batcher.flush();

    expect(published).toEqual([["a", "b"]]);
  });

  it("backs off after a slow flush and returns to the floor after a fast one", async () => {
    const durations = [250, 10];
    const batcher = createAdaptiveAsyncBatcher<string>({
      minDelayMs: 100,
      maxDelayMs: 1000,
      ewmaAlpha: 1,
      latencyMultiplier: 2,
      flush: async () => {
        const duration = durations.shift() ?? 10;
        await new Promise((resolve) => setTimeout(resolve, duration));
      },
    });

    batcher.add("slow");
    await jest.advanceTimersByTimeAsync(100);
    await jest.advanceTimersByTimeAsync(250);
    await batcher.flush();
    expect(batcher.snapshot().nextDelayMs).toBe(500);

    batcher.add("fast");
    await jest.advanceTimersByTimeAsync(500);
    await jest.advanceTimersByTimeAsync(10);
    await batcher.flush();
    expect(batcher.snapshot().nextDelayMs).toBe(100);
  });

  it("flushes once the max item count is reached", async () => {
    const published: number[][] = [];
    const batcher = createAdaptiveAsyncBatcher<number>({
      minDelayMs: 100,
      maxDelayMs: 1000,
      maxItems: 3,
      flush: async (items) => {
        published.push(items);
      },
    });

    batcher.add(1);
    batcher.add(2);
    batcher.add(3);
    await batcher.flush();

    expect(published).toEqual([[1, 2, 3]]);
  });

  describe("while the sink is stuck", () => {
    // Each flush waits until release() is called.
    function stuckSink<T>() {
      const published: T[][] = [];
      const pending: (() => void)[] = [];
      return {
        published,
        flush: async (items: T[]) => {
          published.push(items);
          await new Promise<void>((resolve) => pending.push(resolve));
        },
        release: async () => {
          pending.shift()?.();
          await jest.advanceTimersByTimeAsync(0);
        },
      };
    }

    it("counts the batches that wait", async () => {
      const sink = stuckSink<number>();
      const batcher = createAdaptiveAsyncBatcher<number>({
        minDelayMs: 100,
        maxDelayMs: 1000,
        maxItems: 2,
        flush: sink.flush,
      });
      for (let i = 0; i < 7; i++) batcher.add(i, { size: 10 });
      await jest.advanceTimersByTimeAsync(0);
      expect(batcher.snapshot()).toMatchObject({
        pendingItems: 1,
        pendingBytes: 10,
        flushInFlight: true,
        waitingBatches: 2,
        waitingItems: 4,
        waitingBytes: 40,
      });
    });

    it.each([
      ["batches", { maxWaitingBatches: 2 }],
      ["bytes", { maxWaitingBytes: 45 }],
    ])(
      "drops the oldest waiting batches over the limit of %s",
      async (_, limit) => {
        const sink = stuckSink<number>();
        const dropped: unknown[] = [];
        const batcher = createAdaptiveAsyncBatcher<number>({
          minDelayMs: 100,
          maxDelayMs: 1000,
          maxItems: 2,
          ...limit,
          flush: sink.flush,
          onDropWaiting: (stats) => dropped.push(stats),
        });
        batcher.add(0, { size: 10 });
        batcher.add(1, { size: 10 });
        await jest.advanceTimersByTimeAsync(0);
        for (let i = 2; i < 10; i++) batcher.add(i, { size: 10 });
        const flushed = batcher.flush();
        expect(batcher.snapshot()).toMatchObject({
          waitingBatches: 2,
          waitingBytes: 40,
        });
        expect(dropped).toEqual([
          { batches: 1, items: 2, bytes: 20 },
          { batches: 1, items: 2, bytes: 20 },
        ]);
        for (let i = 0; i < 3; i++) await sink.release();
        await flushed;
        expect(sink.published).toEqual([
          [0, 1],
          [6, 7],
          [8, 9],
        ]);
        expect(batcher.snapshot()).toMatchObject({
          flushInFlight: false,
          waitingBatches: 0,
          waitingBytes: 0,
        });
      },
    );

    it("keeps the newest batch even if it alone is over the limit", async () => {
      const sink = stuckSink<string>();
      const batcher = createAdaptiveAsyncBatcher<string>({
        minDelayMs: 100,
        maxDelayMs: 1000,
        maxWaitingBytes: 5,
        flush: sink.flush,
      });
      batcher.add("a", { flush: true });
      await jest.advanceTimersByTimeAsync(0);
      batcher.add("b", { flush: true });
      batcher.add("large", { flush: true, size: 100 });
      await sink.release();
      await sink.release();
      expect(sink.published).toEqual([["a"], ["large"]]);
    });

    it("compacts all that waits into one batch", async () => {
      const sink = stuckSink<number>();
      const batcher = createAdaptiveAsyncBatcher<number>({
        minDelayMs: 100,
        maxDelayMs: 1000,
        estimateSize: () => 10,
        // odd numbers replace each other, even ones all stay
        compact: (items) => {
          const odd = items.filter((x) => x % 2 === 1).at(-1);
          return items.filter((x) => x % 2 === 0 || x === odd);
        },
        flush: sink.flush,
      });
      batcher.add(0, { flush: true });
      await jest.advanceTimersByTimeAsync(0);
      for (let i = 1; i <= 7; i++) batcher.add(i, { flush: true });
      expect(batcher.snapshot()).toMatchObject({
        waitingBatches: 1,
        waitingItems: 4,
        waitingBytes: 40,
      });
      const done = jest.fn();
      void batcher.flush().then(done);
      await sink.release();
      expect(done).not.toHaveBeenCalled();
      await sink.release();
      expect(done).toHaveBeenCalled();
      expect(sink.published).toEqual([[0], [2, 4, 6, 7]]);
    });
  });

  it("keeps nothing per call that waits while the sink is stuck", async () => {
    let release!: () => void;
    const stuck = new Promise<void>((resolve) => (release = resolve));
    const batcher = createAdaptiveAsyncBatcher<number>({
      minDelayMs: 100,
      maxDelayMs: 1000,
      compact: (items) => items.slice(-1),
      flush: async () => await stuck,
    });
    // snapshot() can't show who waits, so count promises that aren't settled
    const unsettled = new Set<number>();
    const hook = createHook({
      init: (id, type) => type === "PROMISE" && unsettled.add(id),
      promiseResolve: (id) => unsettled.delete(id),
    });
    hook.enable();
    try {
      void batcher.flush(); // the hook sees promises of this kind
      batcher.add(0, { flush: true });
      const explicit = batcher.flush();
      await jest.advanceTimersByTimeAsync(0);
      const before = unsettled.size;
      expect(before).toBeGreaterThan(0);
      for (let i = 1; i <= 1000; i++) {
        batcher.add(i, { flush: true });
        batcher.startFlush(); // nothing is buffered
        batcher.add(i);
        jest.advanceTimersByTime(1000); // the timer
      }
      expect(batcher.snapshot()).toMatchObject({
        waitingBatches: 1,
        waitingItems: 1,
      });
      expect(unsettled.size - before).toBeLessThan(10);
      release();
      await explicit;
      await batcher.flush();
      expect(batcher.snapshot()).toMatchObject({
        waitingBatches: 0,
        flushInFlight: false,
      });
    } finally {
      hook.disable();
    }
  });

  it("gives a failure to each caller that waits, also a later one", async () => {
    const unhandled = jest.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const batcher = createAdaptiveAsyncBatcher<string>({
        minDelayMs: 100,
        maxDelayMs: 1000,
        flush: async () => {
          throw Error("sink failed");
        },
      });
      batcher.add("nobody waits", { flush: true });
      await jest.advanceTimersByTimeAsync(0);
      await expect(batcher.flush()).rejects.toThrow("sink failed");
      batcher.add("two wait");
      await Promise.all([
        expect(batcher.flush()).rejects.toThrow("sink failed"),
        expect(batcher.close()).rejects.toThrow("sink failed"),
      ]);
      jest.useRealTimers();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("goes on after a failed flush and reports it to its caller", async () => {
    const published: string[][] = [];
    const batcher = createAdaptiveAsyncBatcher<string>({
      minDelayMs: 100,
      maxDelayMs: 1000,
      flush: async (items) => {
        if (items[0] === "bad") throw Error("sink failed");
        published.push(items);
      },
    });
    batcher.add("bad");
    const bad = expect(batcher.flush()).rejects.toThrow("sink failed");
    batcher.add("good");
    await batcher.flush();
    await bad;
    expect(published).toEqual([["good"]]);
  });
});
