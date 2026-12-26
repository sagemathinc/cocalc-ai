import { projectSubject } from "@cocalc/conat/names";
import type { DKV, DKVOptions } from "@cocalc/conat/sync/dkv";
import { JUPYTER_SYNCDB_EXTENSIONS } from "@cocalc/util/jupyter/names";
import { sha1 } from "@cocalc/util/misc";
import { DataEncoding, decode, encode } from "@cocalc/conat/core/codec";

export const JUPYTER_LIVE_RUN_SERVICE = "jupyter-live-run";
export const JUPYTER_LIVE_RUN_STORE_PREFIX = "jupyter-live-run-v2";

type LiveRunStoreClient = {
  dkv?: <T>(opts: DKVOptions) => Promise<DKV<T>>;
  sync?: {
    dkv?: <T>(opts: DKVOptions) => Promise<DKV<T>>;
  };
};

export type JupyterLiveRunMessage = {
  id?: string;
  run_id?: string;
  lifecycle?: string;
  msg_type?: string;
  metadata?: unknown;
  content?: any;
  buffers?: unknown;
  done?: boolean;
  more_output?: boolean;
};

export type JupyterLiveRunBatch = {
  path: string;
  run_id: string;
  id: string;
  seq: number;
  mesgs: JupyterLiveRunMessage[];
  sent_at_ms: number;
};

// What readers get for a run, see jupyterLiveRuns.
export type JupyterLiveRunSnapshot = {
  path: string;
  run_id: string;
  // Without a gap.
  batches: JupyterLiveRunBatch[];
  updated_at_ms: number;
  // It has ended, and all its batches are here.
  done?: boolean;
  // Not given by older projects:
  // - the first batch that is still kept: older ones were dropped, since too
  //   much is kept otherwise.
  first_seq?: number;
  // - the last one that there is. If batches ends before it, then the rest is
  //   not here yet.
  last_seq?: number;
  // - it has ended, whether or not all its batches are here.
  ended?: boolean;
};

/*
How a run is kept in the store, so that somebody who connects later, or again,
gets its output:

- a head: small, and written again with each batch.
- each batch in a record of its own, which is written once. If all batches were
  in one record, then each new batch would write all earlier ones again.
- one record as it was before there were those, with the key of the run. It is
  only for pages and command lines of that age, which can stay open for days
  while the project is newer. See OlderReaders. They ignore every record without
  a path at the top, so they don't see the others.

A project of that age only writes the last one, and it is read, too.
*/
type HeadRecord = {
  head: {
    path: string;
    run_id: string;
    first_seq: number;
    last_seq: number;
    // of all batches that are kept
    bytes: number;
    updated_at_ms: number;
    ended: boolean;
  };
};

type BatchRecord = { batch: JupyterLiveRunBatch };

type SingleRecord = JupyterLiveRunSnapshot & {
  // There is a head as well.
  for_older_readers?: true;
};

// what is left of a batch that is not kept anymore, until it expires
type ExpiringRecord = { batch?: undefined };

export type JupyterLiveRunRecord =
  | HeadRecord
  | BatchRecord
  | SingleRecord
  | ExpiringRecord;

type LiveRunRecords = Pick<
  DKV<JupyterLiveRunRecord>,
  "set" | "delete" | "getAll"
>;

type LiveRunWriterStore = LiveRunRecords & {
  has: (key: string) => boolean;
  on: (
    event: "change",
    listener: (change: { key: string; value?: unknown }) => void,
  ) => unknown;
};

export interface JupyterLiveRunLimits {
  // of one run (all runs of a notebook that have ended: see prune below)
  maxBytes: number;
  maxBatches: number;
}

// The server silently drops the oldest records of a store in memory that is
// larger than 64 MB (EPHEMERAL_MAX_BYTES), so all together has to be less: this
// for the run, the same for those that have ended, and for each of the two 4 MB
// for older readers.
export const JUPYTER_LIVE_RUN_LIMITS: JupyterLiveRunLimits = {
  maxBytes: 24 * 1024 * 1024,
  // At most 20 are sent in a second, except for large ones. To clear many of them
  // is work for each page that has the notebook open.
  maxBatches: 2000,
};

// A run that isn't done, isn't active in the project, and has not changed for
// this long, was left behind when the project stopped.
const ABANDONED_MS = 2 * 60 * 1000;

const MAX_PAGE_BYTES = 1024 * 1024;

// A batch with more than this is split, if it has several messages.
const MAX_BATCH_BYTES = MAX_PAGE_BYTES / 2;

function encoded(mesg: unknown): Uint8Array {
  return encode({ encoding: DataEncoding.MsgPack, mesg });
}

export function splitJupyterLiveRunMessages<T>(mesgs: T[]): T[][] {
  if (mesgs.length <= 1 || encoded(mesgs).length <= MAX_BATCH_BYTES) {
    return [mesgs];
  }
  const result: T[][] = [];
  let current: T[] = [];
  let bytes = 0;
  for (const mesg of mesgs) {
    const size = encoded(mesg).length;
    if (current.length > 0 && bytes + size > MAX_BATCH_BYTES) {
      result.push(current);
      current = [];
      bytes = 0;
    }
    current.push(mesg);
    bytes += size;
  }
  result.push(current);
  return result;
}

function headKey(runKey: string): string {
  return `${runKey}\nhead`;
}

function batchKey(runKey: string, seq: number): string {
  return `${runKey}\n${seq}`;
}

function headOf(record?: JupyterLiveRunRecord): HeadRecord["head"] | undefined {
  return (record as HeadRecord | undefined)?.head;
}

function batchOf(
  record?: JupyterLiveRunRecord,
): JupyterLiveRunBatch | undefined {
  return (record as BatchRecord | undefined)?.batch;
}

function singleOf(record?: JupyterLiveRunRecord): SingleRecord | undefined {
  const single = record as SingleRecord | undefined;
  return Array.isArray(single?.batches) ? single : undefined;
}

// Deleting a key leaves a tombstone for a day, which everybody who opens the
// store loads: too much for thousands of batches. So they are replaced by
// nothing, which expires. (Not deleted by their sequence number in the store:
// that can belong to another record after the store was lost and starts again.)
const EXPIRE_MS = 5 * 60 * 1000;

function dropBatch(store: LiveRunRecords, key: string): void {
  store.set(key, {}, { ttl: EXPIRE_MS });
}

function isDropped(record: JupyterLiveRunRecord): boolean {
  return !("batch" in record || "batches" in record || "head" in record);
}

/*
Pages and command lines from before each batch had its own record only read the
single record. It has the same limit on outputs as when they were made. To write
it again costs as much as everything in it, so after that it isn't written for a
time that is proportional to its size.

This can be removed when no pages and command lines of that age are used anymore
(it was added in December 2026).
*/
const OLDER_READERS = {
  maxOutputs: 500,
  maxBytes: 4 * 1024 * 1024,
  bytesPerMs: 1000,
};

class OlderReaders {
  private batches: JupyterLiveRunBatch[] = [];
  private bytes = 0;
  private outputs = 0;
  private omitted?: JupyterLiveRunBatch;
  private nextWrite = 0;
  private done = false;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly store: LiveRunWriterStore,
    private readonly run: { path: string; run_id: string },
  ) {
    this.write(false);
  }

  add = (batch: JupyterLiveRunBatch, bytes: number): void => {
    if (this.omitted != null) return;
    this.outputs += batch.mesgs.filter(({ lifecycle }) => !lifecycle).length;
    this.bytes += bytes;
    if (
      this.outputs > OLDER_READERS.maxOutputs ||
      this.bytes > OLDER_READERS.maxBytes
    ) {
      this.omitted = batch;
      return;
    }
    this.batches.push(batch);
    if (this.timer != null) return;
    const wait = this.nextWrite - Date.now();
    if (wait <= 0) {
      this.write(false);
    } else {
      this.timer = setTimeout(() => this.write(false), wait);
      this.timer.unref?.();
    }
  };

  finish = (): void => {
    if (this.omitted != null) {
      // as if the output had been stopped by the limit
      const id = this.omitted.mesgs.find((mesg) => mesg.id != null)?.id;
      const { run_id } = this.run;
      this.batches.push({
        ...this.omitted,
        mesgs: [{ ...(id != null ? { id } : {}), run_id, more_output: true }],
      });
    }
    this.write(true);
  };

  close = (): void => {
    clearTimeout(this.timer);
  };

  // All batches of the run up to now, unless that is too much.
  all = (): JupyterLiveRunBatch[] | undefined =>
    this.omitted == null ? this.batches : undefined;

  // if it was lost with the store
  restore = (): void => {
    if (!this.store.has(jupyterLiveRunKey(this.run))) {
      this.write(this.done);
    }
  };

  private write = (done: boolean): void => {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.done = done;
    this.store.set(jupyterLiveRunKey(this.run), {
      ...this.run,
      batches: [...this.batches],
      updated_at_ms: Date.now(),
      done,
      for_older_readers: true,
    });
    this.nextWrite = Date.now() + this.bytes / OLDER_READERS.bytesPerMs;
  };
}

// Which key is gone from a store, or has no batch anymore. All writers of a store
// have one listener together: there is one for each run of the last minute.
type LostListener = (key: string, dropped: boolean) => void;
const lostListeners = new WeakMap<LiveRunWriterStore, Set<LostListener>>();

function onLost(store: LiveRunWriterStore, listener: LostListener) {
  let listeners = lostListeners.get(store);
  if (listeners == null) {
    const all = (listeners = new Set<LostListener>());
    lostListeners.set(store, all);
    store.on("change", ({ key, value }) => {
      const record = value as JupyterLiveRunRecord | undefined;
      if (record !== undefined && !isDropped(record)) return;
      for (const f of all) f(key, record !== undefined);
    });
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

// If the head of a run is gone, but none of its batches, and it didn't change for
// this long, then probably a page removed it: they do that after 10 s if the
// kernel is idle. Then only more output, or the end of the run, brings it back.
// It is the same if the store lost it, and the batches are not saved yet or not
// kept anymore (a large run, after a second loss): until then a new reader sees
// no run at all.
const FORGOTTEN_MS = 5000;

export class JupyterLiveRunWriter {
  private readonly key: string;
  private readonly limits: JupyterLiveRunLimits;
  private readonly olderReaders: OlderReaders;
  private kept: { seq: number; bytes: number }[] = [];
  private bytes = 0;
  private lastSeq = 0;
  private ended = false;
  private checking = false;
  private headWrittenAt = 0;
  private forgotten = false;
  // since it was looked at last
  private lost = false;
  private readonly stopListening: () => void;

  constructor(
    private readonly store: LiveRunWriterStore,
    private readonly run: { path: string; run_id: string },
    limits?: Partial<JupyterLiveRunLimits>,
  ) {
    this.key = jupyterLiveRunKey(run);
    this.limits = { ...JUPYTER_LIVE_RUN_LIMITS, ...limits };
    this.writeHead();
    this.olderReaders = new OlderReaders(store, run);
    this.stopListening = onLost(store, this.handleLost);
  }

  add = (mesgs: JupyterLiveRunMessage[]): JupyterLiveRunBatch => {
    this.repairLost();
    const seq = ++this.lastSeq;
    const data = encoded({
      ...this.run,
      seq,
      id: `${this.run.run_id}:${seq}`,
      mesgs,
      sent_at_ms: Date.now(),
    });
    // As it comes back from the store, without the values that are undefined
    // (each message about the start of a run or cell has some). The store takes
    // a record that comes back different for one that isn't saved yet, for as
    // long as it is open, and then repairLost would never see that it is lost.
    const batch: JupyterLiveRunBatch = decode({
      encoding: DataEncoding.MsgPack,
      data,
    });
    const bytes = data.length;
    this.kept.push({ seq, bytes });
    this.bytes += bytes;
    // The oldest ones, so somebody who was away for a moment can go on. If it
    // is too large on its own, then this one as well.
    const drop: number[] = [];
    while (
      this.bytes > this.limits.maxBytes ||
      this.kept.length > this.limits.maxBatches
    ) {
      const oldest = this.kept.shift()!;
      this.bytes -= oldest.bytes;
      drop.push(oldest.seq);
    }
    if (this.kept.length > 0) {
      this.store.set(batchKey(this.key, seq), { batch });
    }
    this.writeHead();
    for (const old of drop) {
      if (old !== seq) {
        dropBatch(this.store, batchKey(this.key, old));
      }
    }
    this.olderReaders.add(batch, bytes);
    this.olderReaders.restore();
    return batch;
  };

  finish = (): void => {
    this.repairLost();
    this.ended = true;
    this.writeHead();
    this.olderReaders.finish();
  };

  remove = async (): Promise<void> => {
    this.forget();
    await removeRuns(this.store, new Set([this.run.run_id]));
  };

  // The store is only in memory: when the server that has it starts again, it is
  // empty, except for what is not saved yet. (The server also drops the oldest
  // records if a store is too large.) What is lost is written again, if all of
  // the run is still here for older readers. If not, the head must not promise
  // what is lost, or readers wait for it, and don't see what comes after it.
  private repairLost = (): boolean => {
    const isThere = ({ seq }) => this.store.has(batchKey(this.key, seq));
    if (this.kept.length === 0) return false;
    // (all are looked at only after it was told: this is for each batch)
    if (!this.lost && isThere(this.kept[0])) return false;
    this.lost = false;
    let end = this.kept.length;
    while (end > 0 && isThere(this.kept[end - 1])) end--;
    if (end === 0) return false;
    const all = this.olderReaders.all();
    if (all != null) {
      for (const batch of this.kept.slice(0, end)) {
        if (!isThere(batch)) {
          // (the first one has number 1)
          this.store.set(batchKey(this.key, batch.seq), {
            batch: all[batch.seq - 1],
          });
        }
      }
      return true;
    }
    for (const { bytes } of this.kept.splice(0, end)) {
      this.bytes -= bytes;
    }
    return true;
  };

  // So that it is also right if there is no more output for a long time.
  private handleLost = (key: string, dropped: boolean): void => {
    if (key !== this.key && !key.startsWith(`${this.key}\n`)) return;
    // (the head and the record for older readers have none)
    const seq = Number(key.slice(this.key.length + 1));
    if (seq >= 1) {
      if (!(seq >= this.kept[0]?.seq)) return;
      if (dropped) {
        this.forget();
        return;
      }
      this.lost = true;
    }
    if (this.checking) return;
    // after all that is lost at the same time
    this.checking = true;
    queueMicrotask(() => {
      this.checking = false;
      if (this.forgotten) return;
      try {
        const hasHead = () => this.store.has(headKey(this.key));
        if (this.ended && !this.lost) {
          if (!hasHead()) this.forget();
          return;
        }
        if (this.repairLost()) {
          this.writeHead();
        } else if (Date.now() - this.headWrittenAt >= FORGOTTEN_MS) {
          return;
        } else if (!hasHead()) {
          // it can be lost alone, if no batch was saved yet
          this.writeHead();
        }
        this.olderReaders.restore();
      } catch {
        // the store was closed meanwhile
      }
    });
  };

  // A page or the next run removed it from the store, after it ended. It must
  // not come back when the store is lost.
  private forget = (): void => {
    this.forgotten = true;
    this.stopListening();
    this.kept = [];
    this.olderReaders.close();
  };

  private writeHead = (): void => {
    this.headWrittenAt = Date.now();
    this.store.set(headKey(this.key), {
      head: {
        ...this.run,
        first_seq: this.kept[0]?.seq ?? this.lastSeq + 1,
        last_seq: this.lastSeq,
        bytes: this.bytes,
        updated_at_ms: Date.now(),
        ended: this.ended,
      },
    });
  };
}

// Each of them is a change in all pages that have the notebook open, so they
// get some time in between.
const REMOVE_STEP = 100;
const REMOVE_PAUSE_MS = 100;

async function removeRuns(
  store: LiveRunRecords,
  run_ids: Set<string>,
): Promise<void> {
  const all = store.getAll();
  const batches: string[] = [];
  for (const key in all) {
    const batch = batchOf(all[key]);
    if (batch != null) {
      if (run_ids.has(batch.run_id)) batches.push(key);
      continue;
    }
    const run = headOf(all[key]) ?? singleOf(all[key]);
    if (run != null && run_ids.has(run.run_id)) {
      // Really deleted, so that everybody hears of it, also who is away for
      // longer: without its head a run is gone, whatever else of it they have.
      store.delete(key);
    }
  }
  for (let i = 0; i < batches.length; i += REMOVE_STEP) {
    if (i > 0) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, REMOVE_PAUSE_MS).unref?.();
      });
    }
    for (const key of batches.slice(i, i + REMOVE_STEP)) {
      dropBatch(store, key);
    }
  }
}

// The runs in a store, given all its records.
export function jupyterLiveRuns(
  all: Record<string, JupyterLiveRunRecord>,
): JupyterLiveRunSnapshot[] {
  const batches = new Map<string, Map<number, JupyterLiveRunBatch>>();
  const runs: (HeadRecord["head"] | SingleRecord)[] = [];
  for (const key in all) {
    const batch = batchOf(all[key]);
    if (batch == null) {
      const run = headOf(all[key]) ?? singleOf(all[key]);
      if (run != null && !("for_older_readers" in run)) {
        runs.push(run);
      }
      continue;
    }
    let ofRun = batches.get(batch.run_id);
    if (ofRun == null) {
      ofRun = new Map();
      batches.set(batch.run_id, ofRun);
    }
    ofRun.set(batch.seq, batch);
  }
  return runs.map((run) => {
    if ("batches" in run) return run;
    const { path, run_id, updated_at_ms, first_seq, last_seq, ended } = run;
    // Records can get here in another order: nobody may skip one.
    const v: JupyterLiveRunBatch[] = [];
    for (let seq = first_seq; seq <= last_seq; seq++) {
      const batch = batches.get(run_id)?.get(seq);
      if (batch == null) break;
      v.push(batch);
    }
    return {
      path,
      run_id,
      updated_at_ms,
      first_seq,
      last_seq,
      ended,
      batches: v,
      done: ended && v.length === last_seq - first_seq + 1,
    };
  });
}

export function getJupyterLiveRun(
  store: Pick<LiveRunRecords, "getAll">,
  run_id: string,
): JupyterLiveRunSnapshot | undefined {
  return jupyterLiveRuns(store.getAll()).find((run) => run.run_id === run_id);
}

// Without these there is no such run, for new and for older readers. The project
// deletes the rest when a next run starts.
export function forgetJupyterLiveRun(
  store: {
    get: (key: string) => JupyterLiveRunRecord | undefined;
    delete: (key: string) => void;
  },
  run: { path: string; run_id: string },
): void {
  const key = jupyterLiveRunKey(run);
  for (const k of [headKey(key), key]) {
    if (store.get(k) !== undefined) {
      store.delete(k);
    }
  }
}

// Delete what is left of earlier runs: those that nobody will finish, those
// without a head (a page deleted it), and the oldest ones that have ended, if
// together they are too large.
export async function pruneJupyterLiveRuns(
  store: LiveRunRecords,
  isActive: (run_id: string) => boolean,
  limits?: Partial<JupyterLiveRunLimits>,
): Promise<void> {
  const { maxBytes, maxBatches } = { ...JUPYTER_LIVE_RUN_LIMITS, ...limits };
  const all = store.getAll();
  const remove = new Set<string>();
  const runs = new Map<string, HeadRecord["head"] | SingleRecord>();
  const forOlderReaders = new Map<string, number>();
  for (const key in all) {
    const head = headOf(all[key]);
    const single = singleOf(all[key]);
    const run_id = (head ?? single ?? batchOf(all[key]))?.run_id;
    if (run_id == null || isActive(run_id)) continue;
    // (removed from this again below, if the run is kept)
    remove.add(run_id);
    if (head != null) {
      runs.set(run_id, head);
    } else if (single?.for_older_readers) {
      forOlderReaders.set(run_id, encoded(single).length);
    } else if (single != null) {
      runs.set(run_id, single);
    }
  }
  let bytes = 0;
  let batches = 0;
  const newestFirst = Array.from(runs.values()).sort(
    (a, b) => b.updated_at_ms - a.updated_at_ms,
  );
  for (const run of newestFirst) {
    if ("batches" in run ? run.done : run.ended) {
      if ("batches" in run) {
        bytes += encoded(run).length;
        batches += run.batches.length;
      } else {
        bytes += run.bytes + (forOlderReaders.get(run.run_id) ?? 0);
        batches += run.last_seq - run.first_seq + 1;
      }
      if (bytes > maxBytes + OLDER_READERS.maxBytes || batches > maxBatches) {
        continue;
      }
    } else if (Date.now() - run.updated_at_ms >= ABANDONED_MS) {
      continue;
    }
    remove.delete(run.run_id);
  }
  if (remove.size > 0) {
    await removeRuns(store, remove);
  }
}

// Part of a batch that is larger than a page.
export interface JupyterLiveRunFragment {
  seq: number;
  offset: number;
  total: number;
  data: Uint8Array;
}

export type JupyterLiveRunPage = Omit<
  JupyterLiveRunSnapshot,
  "batches" | "first_seq" | "last_seq" | "ended"
> & {
  batches: JupyterLiveRunBatch[];
  next_seq: number;
  has_more: boolean;
  // Only if asked for: then there are no batches in this page.
  fragment?: JupyterLiveRunFragment;
};

export function jupyterLiveRunPage(
  snapshot: JupyterLiveRunSnapshot,
  after_seq = 0,
  limit = 32,
  // the next batch from this byte on, if it is larger than a page
  fragment_offset?: number,
  encodeBatch: (batch: JupyterLiveRunBatch) => Uint8Array = encoded,
): JupyterLiveRunPage {
  if (
    !Number.isSafeInteger(after_seq) ||
    after_seq < 0 ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 100
  ) {
    throw Error("invalid run replay cursor or page size");
  }
  if (
    fragment_offset != null &&
    (!Number.isSafeInteger(fragment_offset) || fragment_offset < 0)
  ) {
    throw Error("invalid run replay fragment");
  }
  if (snapshot.first_seq != null && after_seq + 1 < snapshot.first_seq) {
    // Never go on without it as if it had not been there.
    throw Error("this output of the run is not kept anymore");
  }
  const page: JupyterLiveRunPage = {
    path: snapshot.path,
    run_id: snapshot.run_id,
    updated_at_ms: snapshot.updated_at_ms,
    done: snapshot.done,
    batches: [],
    next_seq: after_seq,
    has_more: false,
  };
  for (const batch of snapshot.batches) {
    if (batch.seq <= after_seq) continue;
    if (page.batches.length === limit) {
      page.has_more = true;
      break;
    }
    const previousSeq = page.next_seq;
    page.next_seq = batch.seq;
    page.batches.push(batch);
    // (if a later piece of it is asked for, then it is known to be too large)
    if (
      (fragment_offset && page.batches.length === 1) ||
      encoded(page).length > MAX_PAGE_BYTES
    ) {
      page.batches.pop();
      page.next_seq = previousSeq;
      if (page.batches.length === 0) {
        if (fragment_offset == null)
          throw Error("run replay batch exceeds response limit");
        const all = encodeBatch(batch);
        if (fragment_offset >= all.length)
          throw Error("invalid run replay fragment");
        page.fragment = {
          seq: batch.seq,
          offset: fragment_offset,
          total: all.length,
          data: all.slice(fragment_offset, fragment_offset + MAX_BATCH_BYTES),
        };
      }
      page.has_more = true;
      break;
    }
  }
  return page;
}

export function canonicalJupyterLiveRunPath(path: string): string {
  const suffix = `.${JUPYTER_SYNCDB_EXTENSIONS}`;
  if (!path.endsWith(suffix)) {
    return path;
  }
  const slash = path.lastIndexOf("/");
  const dir = slash === -1 ? "" : path.slice(0, slash + 1);
  const tail = slash === -1 ? path : path.slice(slash + 1);
  if (!tail.startsWith(".")) {
    return path;
  }
  return `${dir}${tail.slice(1, tail.length - suffix.length)}`;
}

export function jupyterLiveRunSubject(opts: {
  project_id: string;
  path: string;
}): string {
  return projectSubject({
    project_id: opts.project_id,
    service: JUPYTER_LIVE_RUN_SERVICE,
    path: canonicalJupyterLiveRunPath(opts.path),
  });
}

export function jupyterLiveRunKey(opts: {
  path: string;
  run_id: string;
}): string {
  return `${canonicalJupyterLiveRunPath(opts.path)}\n${opts.run_id}`;
}

export function jupyterLiveRunStoreName(path: string): string {
  return `${JUPYTER_LIVE_RUN_STORE_PREFIX}-${sha1(canonicalJupyterLiveRunPath(path))}`;
}

export async function openJupyterLiveRunStore(opts: {
  client: LiveRunStoreClient;
  project_id: string;
  path: string;
}): Promise<DKV<JupyterLiveRunRecord>> {
  const openFrontend = opts.client.dkv;
  const openCore = opts.client.sync?.dkv;
  if (openFrontend == null && openCore == null) {
    throw Error("client does not support dkv()");
  }
  const canonicalPath = canonicalJupyterLiveRunPath(opts.path);
  const dkvOptions = {
    project_id: opts.project_id,
    name: jupyterLiveRunStoreName(canonicalPath),
    desc: {
      service: JUPYTER_LIVE_RUN_SERVICE,
      path: canonicalPath,
    },
    ephemeral: true,
  };
  return (
    (await openFrontend?.<JupyterLiveRunRecord>(dkvOptions)) ??
    (await openCore!<JupyterLiveRunRecord>(dkvOptions))
  );
}
