/*
Adaptive batching for async sinks that can become the bottleneck under load.

Use this when individual events arrive quickly, but flushing each one
independently would overload an async writer such as sqlite, a socket, or a
remote RPC. The batcher keeps a minimum delay floor for low-latency updates,
measures actual flush latency, and backs off toward a larger delay when the
sink slows down. Immediate terminal events can still force a flush.

Batches are flushed one at a time, in order. maxItems and maxBytes only say when
a batch is full; they do not limit how many full batches wait while the sink is
slow or stuck. For that, use compact (later items replace or join earlier ones,
so that at most one batch waits) or maxWaitingBatches / maxWaitingBytes (the
oldest waiting batches are dropped).
*/

type AddToAdaptiveBatchOptions = {
  flush?: boolean;
  size?: number;
};

export type AdaptiveAsyncBatcherSnapshot = {
  pendingItems: number;
  pendingBytes: number;
  timerScheduled: boolean;
  flushInFlight: boolean;
  // Full batches that wait for the one being flushed.
  waitingBatches: number;
  waitingItems: number;
  waitingBytes: number;
  estimatedLatencyMs?: number;
  nextDelayMs: number;
};

export type AdaptiveAsyncBatcherDropStats = {
  batches: number;
  items: number;
  bytes: number;
};

type WaitingBatch<T> = {
  items: T[];
  bytes: number;
  delayMs: number;
  promise: Promise<void>;
  resolve: () => void;
  reject: (err: unknown) => void;
};

export type AdaptiveAsyncBatcherFlushStats = {
  batchSize: number;
  batchBytes: number;
  durationMs: number;
  scheduledDelayMs: number;
  estimatedLatencyMs?: number;
  nextDelayMs: number;
};

export type AdaptiveAsyncBatcher<T> = {
  add(item: T, options?: AddToAdaptiveBatchOptions): void;
  // Starts flushing what is buffered, without waiting for it.  Use this, not
  // "void flush()": a call of flush() waits for the newest batch even if
  // nothing is buffered, so with a stuck sink such calls pile up in memory.
  startFlush(): void;
  // Waits until everything added so far is flushed; rejects if the newest
  // batch failed.
  flush(): Promise<void>;
  close(): Promise<void>;
  snapshot(): AdaptiveAsyncBatcherSnapshot;
};

export function createAdaptiveAsyncBatcher<T>({
  minDelayMs,
  maxDelayMs,
  initialDelayMs = minDelayMs,
  ewmaAlpha = 0.25,
  latencyMultiplier = 2,
  maxItems = Number.POSITIVE_INFINITY,
  maxBytes = Number.POSITIVE_INFINITY,
  maxWaitingBatches = Number.POSITIVE_INFINITY,
  maxWaitingBytes = Number.POSITIVE_INFINITY,
  estimateSize,
  compact,
  flush,
  onFlushComplete,
  onDropWaiting,
  now = Date.now,
}: {
  minDelayMs: number;
  maxDelayMs: number;
  initialDelayMs?: number;
  ewmaAlpha?: number;
  latencyMultiplier?: number;
  maxItems?: number;
  maxBytes?: number;
  // The newest waiting batch is always kept, however large it is.
  maxWaitingBatches?: number;
  maxWaitingBytes?: number;
  estimateSize?: (item: T) => number;
  // Returns the items still worth flushing, in order. With this, a new batch
  // joins the one that already waits, so it has to limit the total itself.
  compact?: (items: T[]) => T[];
  flush: (items: T[]) => Promise<void>;
  onFlushComplete?: (stats: AdaptiveAsyncBatcherFlushStats) => void;
  onDropWaiting?: (stats: AdaptiveAsyncBatcherDropStats) => void;
  now?: () => number;
}): AdaptiveAsyncBatcher<T> {
  if (!(minDelayMs > 0)) {
    throw new Error("minDelayMs must be positive");
  }
  if (!(maxDelayMs >= minDelayMs)) {
    throw new Error("expected minDelayMs <= maxDelayMs");
  }
  if (!(initialDelayMs >= minDelayMs && initialDelayMs <= maxDelayMs)) {
    throw new Error("expected initialDelayMs to be within the min/max delay");
  }
  if (!(ewmaAlpha > 0 && ewmaAlpha <= 1)) {
    throw new Error("expected ewmaAlpha to satisfy 0 < ewmaAlpha <= 1");
  }
  if (!(latencyMultiplier >= 1)) {
    throw new Error("expected latencyMultiplier >= 1");
  }
  if (!(maxItems >= 1)) {
    throw new Error("expected maxItems >= 1");
  }
  if (!(maxBytes >= 1)) {
    throw new Error("expected maxBytes >= 1");
  }
  if (!(maxWaitingBatches >= 1)) {
    throw new Error("expected maxWaitingBatches >= 1");
  }
  if (!(maxWaitingBytes >= 1)) {
    throw new Error("expected maxWaitingBytes >= 1");
  }

  let closed = false;
  let estimatedLatencyMs: number | undefined;
  let nextDelayMs = clampDelay(initialDelayMs);
  let batch: T[] = [];
  let batchBytes = 0;
  let timer: NodeJS.Timeout | null = null;
  let scheduledDelayMs = 0;
  // The newest full batch; it is done only after all batches before it.
  let newest: Promise<void> = Promise.resolve();
  const waiting: WaitingBatch<T>[] = [];
  let waitingBytes = 0;
  let flushInFlight = false;

  function clampDelay(value: number): number {
    return Math.min(maxDelayMs, Math.max(minDelayMs, Math.ceil(value)));
  }

  function updateNextDelay(durationMs: number): void {
    estimatedLatencyMs =
      estimatedLatencyMs == null
        ? durationMs
        : estimatedLatencyMs * (1 - ewmaAlpha) + durationMs * ewmaAlpha;
    nextDelayMs = clampDelay(estimatedLatencyMs * latencyMultiplier);
  }

  function clearTimer(): number {
    const delay = scheduledDelayMs;
    if (timer != null) {
      clearTimeout(timer);
      timer = null;
    }
    scheduledDelayMs = 0;
    return delay;
  }

  function ensureTimer(): void {
    if (closed || timer != null || batch.length === 0) {
      return;
    }
    scheduledDelayMs = nextDelayMs;
    timer = setTimeout(() => {
      timer = null;
      scheduledDelayMs = 0;
      startFlush();
    }, scheduledDelayMs);
    timer.unref?.();
  }

  function sizeOf(item: T): number {
    return Math.max(0, estimateSize?.(item) ?? 1);
  }

  function createWaitingBatch(delayMs: number): WaitingBatch<T> {
    let resolve!: () => void;
    let reject!: (err: unknown) => void;
    const promise = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    // Most batches have nobody who waits for them.  This is the only reaction
    // that isn't from a caller of flush() or close(), who still get the error.
    promise.catch(() => {});
    return { items: [], bytes: 0, delayMs, promise, resolve, reject };
  }

  function setWaitingItems(
    entry: WaitingBatch<T>,
    items: T[],
    bytes: number,
  ): void {
    waitingBytes += bytes - entry.bytes;
    entry.items = items;
    entry.bytes = bytes;
  }

  function enqueue(items: T[], bytes: number, delayMs: number): Promise<void> {
    const last = waiting[waiting.length - 1];
    if (compact != null) {
      const kept = compact(last == null ? items : last.items.concat(items));
      const entry = last ?? createWaitingBatch(delayMs);
      if (last == null) waiting.push(entry);
      setWaitingItems(
        entry,
        kept,
        kept.reduce((sum, item) => sum + sizeOf(item), 0),
      );
      return entry.promise;
    }
    const entry = createWaitingBatch(delayMs);
    waiting.push(entry);
    setWaitingItems(entry, items, bytes);
    return entry.promise;
  }

  function dropOldestWaiting(): void {
    const dropped = { batches: 0, items: 0, bytes: 0 };
    while (
      waiting.length > 1 &&
      (waiting.length > maxWaitingBatches || waitingBytes > maxWaitingBytes)
    ) {
      const entry = waiting.shift()!;
      waitingBytes -= entry.bytes;
      dropped.batches += 1;
      dropped.items += entry.items.length;
      dropped.bytes += entry.bytes;
      entry.resolve();
    }
    if (dropped.batches > 0) onDropWaiting?.(dropped);
  }

  async function flushWaiting(): Promise<void> {
    if (flushInFlight) return;
    flushInFlight = true;
    try {
      // Never call flush from within add().
      await Promise.resolve();
      while (waiting.length > 0) {
        const entry = waiting.shift()!;
        waitingBytes -= entry.bytes;
        const started = now();
        try {
          try {
            await flush(entry.items);
          } finally {
            const durationMs = Math.max(0, now() - started);
            updateNextDelay(durationMs);
            onFlushComplete?.({
              batchSize: entry.items.length,
              batchBytes: entry.bytes,
              durationMs,
              scheduledDelayMs: entry.delayMs,
              estimatedLatencyMs,
              nextDelayMs,
            });
          }
          entry.resolve();
        } catch (err) {
          entry.reject(err);
        }
      }
    } finally {
      flushInFlight = false;
    }
  }

  function startFlush(): void {
    const pendingDelayMs = clearTimer();
    if (batch.length === 0) return;
    const items = batch;
    const itemsBytes = batchBytes;
    batch = [];
    batchBytes = 0;
    newest = enqueue(items, itemsBytes, pendingDelayMs);
    if (flushInFlight) {
      dropOldestWaiting();
    } else {
      void flushWaiting();
    }
  }

  return {
    add(item: T, options?: AddToAdaptiveBatchOptions): void {
      if (closed) return;
      batch.push(item);
      const size = options?.size ?? sizeOf(item);
      batchBytes += Math.max(0, size);
      if (
        options?.flush ||
        batch.length >= maxItems ||
        batchBytes >= maxBytes
      ) {
        startFlush();
        return;
      }
      ensureTimer();
    },

    startFlush,

    async flush(): Promise<void> {
      startFlush();
      await newest;
    },

    async close(): Promise<void> {
      closed = true;
      startFlush();
      await newest;
    },

    snapshot(): AdaptiveAsyncBatcherSnapshot {
      return {
        pendingItems: batch.length,
        pendingBytes: batchBytes,
        timerScheduled: timer != null,
        flushInFlight,
        waitingBatches: waiting.length,
        waitingItems: waiting.reduce((sum, { items }) => sum + items.length, 0),
        waitingBytes,
        estimatedLatencyMs,
        nextDelayMs,
      };
    },
  };
}
