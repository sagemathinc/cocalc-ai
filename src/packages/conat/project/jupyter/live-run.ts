import { projectSubject } from "@cocalc/conat/names";
import type { DKV, DKVOptions } from "@cocalc/conat/sync/dkv";
import { JUPYTER_SYNCDB_EXTENSIONS } from "@cocalc/util/jupyter/names";
import { sha1 } from "@cocalc/util/misc";
import { DataEncoding, encode } from "@cocalc/conat/core/codec";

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
  batches: JupyterLiveRunBatch[];
  updated_at_ms: number;
  done?: boolean;
  // The first batch that is still kept: older ones were dropped, since too much
  // is kept otherwise. Not given: all are there.
  first_seq?: number;
};

/*
How a run is kept in the store, so that somebody who connects later, or again,
gets its output:

- a head, with the key of the run. It is small and written again with each batch.
- each batch in a record of its own, which is written once. If all batches were
  in one record, then each new batch would write all earlier ones again.

A record with a batch looks like a run with only that batch, for the sake of
pages that were loaded before there were such records: they take the batches of
all records of a run. It says done, since those pages would otherwise ask for the
state of the kernel all the time. (In older projects, everything is in the
record with the key of the run.)
*/
type JupyterLiveRunHead = JupyterLiveRunSnapshot & {
  batches: [];
  first_seq: number;
  last_seq: number;
  // of all batches that are kept
  bytes: number;
};

type JupyterLiveRunPart = JupyterLiveRunSnapshot & {
  batches: [JupyterLiveRunBatch];
  part: number;
};

type JupyterLiveRunRecord =
  | JupyterLiveRunSnapshot
  | JupyterLiveRunHead
  | JupyterLiveRunPart;

type LiveRunRecords = Pick<
  DKV<JupyterLiveRunSnapshot>,
  "set" | "delete" | "deleteMany" | "getAll"
>;

export interface JupyterLiveRunLimits {
  // of one run, and also of all runs of a notebook that are done
  maxBytes: number;
  maxBatches: number;
}

export const JUPYTER_LIVE_RUN_LIMITS: JupyterLiveRunLimits = {
  maxBytes: 32 * 1024 * 1024,
  maxBatches: 5000,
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

function partKey(runKey: string, seq: number): string {
  return `${runKey}\n${seq}`;
}

function isPart(record: JupyterLiveRunRecord): record is JupyterLiveRunPart {
  return typeof (record as JupyterLiveRunPart)?.part === "number";
}

function isHead(record: JupyterLiveRunRecord): record is JupyterLiveRunHead {
  return typeof (record as JupyterLiveRunHead)?.last_seq === "number";
}

export class JupyterLiveRunWriter {
  private readonly key: string;
  private readonly limits: JupyterLiveRunLimits;
  private kept: { seq: number; bytes: number }[] = [];
  private bytes = 0;
  private lastSeq = 0;
  private done = false;

  constructor(
    private readonly store: LiveRunRecords,
    private readonly run: { path: string; run_id: string },
    limits?: Partial<JupyterLiveRunLimits>,
  ) {
    this.key = jupyterLiveRunKey(run);
    this.limits = { ...JUPYTER_LIVE_RUN_LIMITS, ...limits };
    this.writeHead();
  }

  add = (mesgs: JupyterLiveRunMessage[]): JupyterLiveRunBatch => {
    const seq = ++this.lastSeq;
    const now = Date.now();
    const batch: JupyterLiveRunBatch = {
      ...this.run,
      seq,
      id: `${this.run.run_id}:${seq}`,
      mesgs,
      sent_at_ms: now,
    };
    const bytes = encoded(batch).length;
    const part: JupyterLiveRunPart = {
      ...this.run,
      batches: [batch],
      part: seq,
      updated_at_ms: now,
      done: true,
    };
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
      this.store.set(partKey(this.key, seq), part);
    }
    this.writeHead();
    const old = drop.filter((x) => x !== seq);
    if (old.length > 0) {
      // (if this fails: nobody reads what is before first_seq, and it is
      // deleted with the run)
      this.store
        .deleteMany(old.map((x) => partKey(this.key, x)))
        .catch(() => {});
    }
    return batch;
  };

  finish = (): void => {
    this.done = true;
    this.writeHead();
  };

  remove = async (): Promise<void> => {
    await deleteRuns(this.store, [this.run.run_id]);
  };

  private writeHead = (): void => {
    const head: JupyterLiveRunHead = {
      ...this.run,
      batches: [],
      first_seq: this.kept[0]?.seq ?? this.lastSeq + 1,
      last_seq: this.lastSeq,
      bytes: this.bytes,
      updated_at_ms: Date.now(),
      done: this.done,
    };
    this.store.set(this.key, head);
  };
}

async function deleteRuns(
  store: LiveRunRecords,
  run_ids: string[],
): Promise<void> {
  const all: Record<string, JupyterLiveRunRecord> = store.getAll();
  const parts: string[] = [];
  for (const key in all) {
    if (!run_ids.includes(all[key]?.run_id)) continue;
    if (isPart(all[key])) {
      parts.push(key);
    } else {
      // Everybody has to hear of this, also who is not connected now: without
      // its head, a run is gone, whatever else of it they still have.
      store.delete(key);
    }
  }
  if (parts.length > 0) {
    await store.deleteMany(parts);
  }
}

// The runs in a store, given all its records.
export function jupyterLiveRuns(
  all: Record<string, JupyterLiveRunSnapshot>,
): JupyterLiveRunSnapshot[] {
  const parts = new Map<string, JupyterLiveRunBatch[]>();
  const runs: JupyterLiveRunRecord[] = [];
  for (const record of Object.values(all) as JupyterLiveRunRecord[]) {
    if (record == null) continue;
    if (!isPart(record)) {
      runs.push(record);
      continue;
    }
    const batches = parts.get(record.run_id);
    if (batches == null) {
      parts.set(record.run_id, [record.batches[0]]);
    } else {
      batches.push(record.batches[0]);
    }
  }
  return runs.map((run) => {
    if (!isHead(run)) return run;
    const { path, run_id, updated_at_ms, first_seq, last_seq } = run;
    const batches = (parts.get(run_id) ?? [])
      .filter(({ seq }) => seq >= first_seq && seq <= last_seq)
      .sort((a, b) => a.seq - b.seq);
    return {
      path,
      run_id,
      updated_at_ms,
      first_seq,
      batches,
      // The head can get here before the last batches.
      done: run.done && batches.length === last_seq - first_seq + 1,
    };
  });
}

export function getJupyterLiveRun(
  store: Pick<LiveRunRecords, "getAll">,
  run_id: string,
): JupyterLiveRunSnapshot | undefined {
  return jupyterLiveRuns(store.getAll()).find((run) => run.run_id === run_id);
}

// Delete what is left of earlier runs: those that nobody will finish, those
// without a head (a page deleted it), and the oldest ones that are done, if
// together they are too large.
export async function pruneJupyterLiveRuns(
  store: LiveRunRecords,
  isActive: (run_id: string) => boolean,
  limits?: Partial<JupyterLiveRunLimits>,
): Promise<void> {
  const { maxBytes, maxBatches } = { ...JUPYTER_LIVE_RUN_LIMITS, ...limits };
  const all = store.getAll();
  const records = new Map<string, number>();
  const runs = new Map<string, JupyterLiveRunRecord>();
  for (const key in all) {
    const record: JupyterLiveRunRecord = all[key];
    if (record == null || isActive(record.run_id)) continue;
    records.set(record.run_id, (records.get(record.run_id) ?? 0) + 1);
    if (!isPart(record)) {
      runs.set(record.run_id, record);
    }
  }
  const remove: string[] = [];
  let bytes = 0;
  let batches = 0;
  const newestFirst = Array.from(records.keys()).sort(
    (a, b) =>
      (runs.get(b)?.updated_at_ms ?? 0) - (runs.get(a)?.updated_at_ms ?? 0),
  );
  for (const run_id of newestFirst) {
    const run = runs.get(run_id);
    if (run?.done) {
      bytes += isHead(run) ? run.bytes : encoded(run).length;
      batches += records.get(run_id)!;
      if (bytes <= maxBytes && batches <= maxBatches) continue;
    } else if (run != null && Date.now() - run.updated_at_ms < ABANDONED_MS) {
      continue;
    }
    remove.push(run_id);
  }
  await deleteRuns(store, remove);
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
  "batches" | "first_seq"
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
    // One before it isn't here yet.
    if (snapshot.first_seq != null && batch.seq !== page.next_seq + 1) break;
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
}): Promise<DKV<JupyterLiveRunSnapshot>> {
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
    (await openFrontend?.<JupyterLiveRunSnapshot>(dkvOptions)) ??
    (await openCore!<JupyterLiveRunSnapshot>(dkvOptions))
  );
}
