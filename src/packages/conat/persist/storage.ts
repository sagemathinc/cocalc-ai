/*
Persistent storage of a specific stream or kv store.

You can set a message by providing optionally a key, buffer and/or json value.
A sequence number and time (in ms since epoch) is assigned and returned.
If the key is provided, it is an arbitrary string and all older messages
with that same key are deleted.  You can efficiently retrieve a message
by its key.  The message content itself is given by the buffer and/or json
value.  The buffer is like the "payload" in NATS, and the json is like
the headers in NATS.

This module is:

  - efficient -- buffer is automatically compressed using zstandard
  - synchronous -- fast enough to meet our requirements even with blocking
  - memory efficient -- nothing in memory beyond whatever key you request

We care about memory efficiency here since it's likely we'll want to have
possibly thousands of these in a single nodejs process at once, but with
less than 1 read/write per second for each.  Thus memory is critical, and
supporting at least 1000 writes/second is what we need.
Fortunately, this implementation can do ~50,000+ writes per second and read
over 500,000 per second.  Yes, it blocks the main thread, but by using
sync node:sqlite, we get speed increases over async code, so this is worth it.


COMPRESSION:

I implemented *sync* lz4-napi compression here and it's very fast,
but it has to be run with async waits in a loop or it doesn't give back
memory, and such throttling may significantly negatively impact performance
and mean we don't get a 100% sync api (like we have now).
The async functions in lz4-napi seem fine.  Upstream report (by me):
https://github.com/antoniomuso/lz4-napi/issues/678
I also tried the rust sync snappy and it had a similar memory leak.  Finally,
I tried zstd-napi and it has a very fast sync implementation that does *not*
need async pauses to not leak memory. So zstd-napi it is.
I then switched to the zstd built into nodejs.
And I like zstandard anyways.

TIERED STORAGE:

You can provide a second path archive for the sqlite file.  If provided, on creation,
this will stat both the main path and the archive path.  If the archive path is
newer, then the file is first copied from the archive path to the normal path,
then opened.   Also, if the archive path is provided, then a backup of the database
is made to the archive path periodically.    We use this for tiered storage in
CoCalc as follows.  The archive path is on a Google Cloud Storage autoclass bucket
that is mounted using gcsfuse.  The normal primary path is on a small fast SSD
persistent disk, which we view as a cache.

NOTE:

We use seconds instead of ms in sqlite since that is the standard
convention for times in sqlite.

DEVELOPMENT:


   s = require('@cocalc/backend/conat/persist').pstream({path:'/tmp/a.db'})

*/

import { refCacheSync } from "@cocalc/util/refcache";
import { randomId } from "@cocalc/conat/names";
import {
  createDatabase,
  type Database,
  compress,
  decompress,
  decompressAsync,
  statSync,
  copyFileSync,
  ensureContainingDirectoryExists,
  assertSafeDatabasePath,
  isProjectOwnedDatabasePath,
  writeCounter,
  durability,
  openBarrier,
  unregisteredStreamOwner,
  type OpenBarrierResult,
  verifiedEviction,
  type VerifiedEvictionResult,
  integrityCheck,
  projectRecovery,
  startupCheck,
} from "./context";
import { posix } from "path";
import { isMainThread } from "worker_threads";
import {
  budgetStats,
  chargeFor,
  ownerBudget,
  rateLimitedError,
  type Charge,
} from "./write-budget";
import {
  writeOrderError,
  type WriteOrder,
} from "./write-order";
import type { JSONValue } from "@cocalc/util/types";
import { EventEmitter } from "events";
import {
  DataEncoding,
  type Headers,
  ConatError,
} from "@cocalc/conat/core/client";
import TTL from "@isaacs/ttlcache";
import { getLogger } from "@cocalc/conat/logger";
import { reuseInFlight } from "@cocalc/util/reuse-in-flight";
import { throttle } from "lodash";
import type { PersistMaintenanceHandle } from "./maintenance/types";
import { decode } from "@cocalc/conat/core/codec";
import { historyLimits, type HistoryLimits } from "./history-limits";

const logger = getLogger("persist:storage");

// ---------------------------------------------------------------------------
// Durability (finding 028, DESIGN §3, §3.2).  Disk-backed streams run with
// synchronous=FULL: a COMMIT that returned OK has synced its WAL frames.

// SQLITE_IOERR_FSYNC and SQLITE_IOERR_DIR_FSYNC: errors returned by fsync,
// from ANY SQLite call (a statement's spill, COMMIT, a checkpoint, close).
// The data they were about may be gone from the disk while still in the page
// cache, so the file is poisoned: never read, written, checkpointed or closed
// again in this process (§3.2.2 A, §3.2.4).
export const SQLITE_IOERR_FSYNC = 1034;
export const SQLITE_IOERR_DIR_FSYNC = 1290;

export function isSqliteSyncError(err: unknown): boolean {
  const code = (err as any)?.errcode;
  return code === SQLITE_IOERR_FSYNC || code === SQLITE_IOERR_DIR_FSYNC;
}

// group commit: at most this much per batch; the rest waits for the next one
export const WRITE_BATCH_MAX_REQUESTS = 500;
export const WRITE_BATCH_MAX_BYTES = 4 * 1024 * 1024;
// an explicit, checked checkpoint once the WAL reaches this many pages (§4.7)
export const CHECKPOINT_WAL_PAGES = 1000;

// W (§3): how long a flush waits for more requests.  0 = only until the
// event loop's current I/O phase ends.  Only the benchmark changes it.
let writeBatchWindowMs = 0;
export function setWriteBatchWindowMs(ms: number): void {
  writeBatchWindowMs = Math.max(0, ms);
}

// 087: another write under a msgID already used (stored, or earlier in the
// same batch).  Not retryable: the same msgID with that body will never be
// accepted.
export function msgIDConflictError(): ConatError {
  return new ConatError(
    "persist: this msgID was already used for a different message",
    { code: "msgid-conflict" },
  );
}

// bounded: the msgID is cut, the body is never logged
function logMsgIDConflict(
  path: string | undefined,
  msgID: string,
  where: "stored" | "batch",
): void {
  streamLifecycle.msgid_conflicts_total += 1;
  logger.warn("persist: msgID reused for a different message (087)", {
    path,
    where,
    msgID: `${msgID}`.slice(0, 64),
  });
}

// The same write (087): every field a client sends with a message.
export function sameWriteOperation(
  a: WriteOperation,
  b: WriteOperation,
): boolean {
  return (
    Number(a.encoding) === Number(b.encoding) &&
    Buffer.from(a.raw).equals(Buffer.from(b.raw)) &&
    JSON.stringify(a.headers ?? null) === JSON.stringify(b.headers ?? null) &&
    (a.key ?? null) === (b.key ?? null) &&
    (a.ttl ?? null) === (b.ttl ?? null) &&
    (a.previousSeq ?? null) === (b.previousSeq ?? null) &&
    JSON.stringify(a.checkpoint ?? null) === JSON.stringify(b.checkpoint ?? null)
  );
}

// A write that did not commit and can be sent again (the client retries).
export function retryableWriteError(
  reason: "poisoned" | "closing" | "aborted" | "unarmed",
): ConatError {
  const message = {
    poisoned:
      "persist: this stream's storage had a sync error and is refused until it is verified; try again later",
    closing: "persist: this stream is closing; try again",
    aborted: "persist: the write was not committed; try again",
    unarmed:
      "persist: the stream's durability record could not be written; try again later",
  }[reason];
  return new ConatError(message, { code: 503 });
}

function lostTransactionError(): ConatError {
  return new ConatError(
    "persist: SQLite rolled back the transaction; the write was not committed; try again",
    { code: 503 },
  );
}

// The class of a write error that every request of its batch gets (V-2): an
// out-of-space error is the stream's, not one request's, so its clients do
// not retry in a loop.  The quota probe that tells quota from a full
// filesystem comes with B-3; until then, none.
let classifyBatchWriteError: (
  err: unknown,
  path: string | undefined,
) => ConatError | undefined = () => undefined;
export function setBatchWriteErrorClassifier(
  f: (err: unknown, path: string | undefined) => ConatError | undefined,
): void {
  classifyBatchWriteError = f;
}
function writeErrorForEveryRequest(
  err: unknown,
  path: string | undefined,
): ConatError | undefined {
  try {
    return classifyBatchWriteError(err, path);
  } catch {
    return undefined;
  }
}

export interface WriteOperation {
  encoding: DataEncoding;
  raw: Buffer;
  headers?: JSONValue;
  key?: string;
  ttl?: number;
  previousSeq?: number;
  // if given, any attempt to publish something again with the same msgID
  // is deduplicated. Use this to prevent accidentally writing twice, e.g.,
  // due to not getting a response back from the server.
  msgID?: string;
  checkpoint?: CheckpointUpdate;
}
export type SetManyResult = Array<
  { seq: number; time: number } | { error: string; code?: any }
>;
type WriteOutcome = { value: any } | { error: unknown };
// per op of a request in a batch: its result, its error, or the earlier op
// of the batch with the same msgID
type OpResult =
  | { value: { seq: number; time: number } }
  | { error: unknown }
  | { duplicateOf: { request: WriteRequest; op: number } };
interface WriteRequest {
  kind: "set" | "setMany";
  ops: WriteOperation[];
  bytes: number;
  // the client's write order (AS-B3-ORDER-1); none for in-process callers
  order?: WriteOrder;
  resolve?: (value: any) => void;
  reject?: (err: unknown) => void;
  outcome?: WriteOutcome;
}

// How many open connections of this process hold the dirty record of a
// logical id (arms are per process, the record is per process: two
// connections to one file, e.g., a cached stream and a noCache one, or files
// shared in NORMAL locking, must not remove it under each other).
const armedConnections = new Map<string, number>();

// Poisoned streams, by path: held here (a strong reference) so that their
// connection is never closed, nor garbage collected, which would checkpoint
// it (§3.2.4 step 5).  The process exits with them open.
const poisonedStreams = new Set<PersistentStream>();
// 028 B-3a: the durability health of this process (alert routing, DESIGN
// §3.2.10; host health, §3.2.3 / §3.2.0).  Only a DEVICE-class poison of a
// file the user cannot write marks the host unhealthy; a poison of a
// user-writable (in-project) file, a quota (Q-F) poison or a failed
// verification never does.
const durabilityHealth = {
  device_poisons_total: 0,
  user_writable_poisons_total: 0,
  project_poisons_total: 0,
  verification_failures_total: 0,
};
function recordFilePoison(id: string | undefined, quota: boolean): void {
  if (quota) return; // counted as a project poison
  if (id != null && isProjectOwnedDatabasePath(`${id}.db`)) {
    durabilityHealth.user_writable_poisons_total += 1;
  } else {
    durabilityHealth.device_poisons_total += 1;
  }
}

export function poisonedStreamPaths(): string[] {
  return [...new Set([...poisonedStreams].map((s) => s.poisonedPath!))];
}

// The disk-backed streams whose connection is open: from the open until a
// close returned OK (a poisoned one, or one whose close could not be armed,
// stays here).
const liveDiskConnections = new Set<PersistentStream>();

// CoCalc Lite may have only a few thousand open files, and each connection to a
// database on disk needs three.  So this counts the connections that are really
// open, not the clients: also one that waits for its release, one that is parked
// and one that can't be closed.  A stream that is open already is always served.
function assertDiskStreamAvailable(): void {
  const max = startupCheck?.()?.maxDiskStreams;
  if (max != null && liveDiskConnections.size >= max) {
    throw new ConatError(
      "persist: too many documents are open; close some of them and try again in a minute",
      { code: 503 },
    );
  }
}

// A connection's prepare/exec are replaced by closures over its stream
// (refuseWhenPoisoned) and over the write counter's cached statements
// (backend/conat/persist-write-rate).  node:sqlite keeps a database alive from
// native code while any of its statements is, so a closed database that
// still holds those closures is never collected, and neither is the stream,
// with everything it references: the bay-0 hub leak of 2026-11-19.  Once the
// connection is closed they have nothing left to guard or count.
function detachConnectionWrappers(db: Database | undefined): void {
  if (db == null) return;
  for (const key of ["prepare", "exec"]) {
    if (Object.prototype.hasOwnProperty.call(db, key)) {
      delete (db as any)[key];
    }
  }
}

// ---------------------------------------------------------------------------
// Fault phases (028 B-3a, DESIGN §7).  Production code only ever calls this
// no-op callback; it has no reset capability.  The STAGING fault-test build
// (its own build target, never part of a production bundle) sets it, to time
// a hard reset into a phase.
export type FaultPhase =
  | "commit"
  | "acked"
  | "checkpoint"
  | "after-restart"
  | "close";
let faultPhase:
  | ((phase: FaultPhase, info: Record<string, string | number>) => void)
  | undefined = undefined;
export function setFaultPhaseCallback(
  cb:
    | ((phase: FaultPhase, info: Record<string, string | number>) => void)
    | undefined,
): void {
  faultPhase = cb;
}

// ---------------------------------------------------------------------------
// The open barrier (028 B-2, DESIGN §3.2.6): before a disk-backed stream is
// served, its -wal, .db and directory are fsync'd.  The persist server runs
// it asynchronously (prepareDurableOpen) right before it constructs the
// stream, which then consumes that pass; any other construction runs it
// synchronously.  A pass is good for exactly one construction.
const openBarrierPassed = new Set<string>();

// The logical owner (a project id, or "host") of each disk stream the server
// opened, for the project-scope poison (Q-F, §3.2.3, §3.2.4).
const streamOwners = new Map<string, string>();

// A quota error RETURNED BY an fsync of ours on a project path (Q-F): every
// stream of that project is poisoned -- its record, and every open
// connection of this process to one of its streams.
function poisonProject(owner: string, info: Record<string, string | number>) {
  if (owner === "host") return;
  durability?.poisonProject(owner, info);
  durabilityHealth.project_poisons_total += 1;
  for (const stream of [...openStreams.keys()]) {
    if (stream.logicalId != null && streamOwners.get(stream.logicalId) === owner) {
      stream.poisonForProject(`${info.where ?? "project"}`, owner);
    }
  }
  logger.warn(
    "persist alert (non-paging): a project's persist files are poisoned after a quota error at fsync (Q-F, finding 028)",
    { owner, ...info },
  );
}

const QUOTA_ERRNOS = new Set(["EDQUOT", "ENOSPC"]);

// The barrier's fsyncs can consume a sync error, so the dirty record exists
// around them (§3.2.6 (e)), held like a connection's arm.
function armForBarrier(id: string): void {
  if (durability == null) throw retryableWriteError("unarmed");
  const holders = armedConnections.get(id) ?? 0;
  if (holders == 0) {
    try {
      durability.arm(id, streamOwners.get(id));
    } catch (err) {
      logger.error("persist: could not create a dirty record (finding 028)", {
        id,
        err: `${err}`,
      });
      throw retryableWriteError("unarmed");
    }
  }
  armedConnections.set(id, holders + 1);
}

function releaseBarrierArm(id: string): void {
  const holders = (armedConnections.get(id) ?? 1) - 1;
  if (holders > 0) {
    armedConnections.set(id, holders);
    return;
  }
  armedConnections.delete(id);
  durability?.disarm(id);
}

// What a barrier result means for the open: ok, or a refusal.  A sync error
// poisons the file (its dirty record, armed before, becomes the poisoned-file
// record); a discovery error proves nothing and is retried (§3.2.1 E0).
function settleOpenBarrier(
  id: string,
  result: OpenBarrierResult,
  owner?: string,
): void {
  if (result.kind == "ok") {
    releaseBarrierArm(id);
    return;
  }
  if (result.kind == "discovery") {
    releaseBarrierArm(id);
    logger.warn("persist: open barrier could not check a file (finding 028)", {
      id,
      path: result.path,
      why: result.why,
    });
    throw new ConatError(
      "persist: this stream's storage could not be verified yet; try again later",
      { code: 503 },
    );
  }
  // a sync error: the record stays and becomes the poison record
  armedConnections.delete(id);
  const projectScope =
    owner != null && owner !== "host" && QUOTA_ERRNOS.has(result.errno);
  durability?.poison(id, {
    where: "open-barrier",
    errno: result.errno,
    ...(projectScope ? { scope: "project", owner: owner! } : {}),
  });
  recordFilePoison(id, projectScope);
  if (projectScope) {
    // Q-F: the project's quota, not this file: every stream of the project
    poisonProject(owner, { where: "open-barrier", errno: result.errno });
  }
  logger.error(
    "PERSIST FILE POISONED (finding 028): the open barrier's fsync returned an error; the file is refused until it is verified",
    { id, path: result.path, errno: result.errno },
  );
  throw retryableWriteError("poisoned");
}

// The owner for a synchronous barrier: the one the server registered, else
// the context's fallback (tests only).  Unknown -> refused, before anything
// is armed: a quota errno could not be scoped to its project (Q-F, AS-B2-SYNC-OWNER).
function ownerForSyncOpen(id: string): string {
  const owner = streamOwners.get(id) ?? unregisteredStreamOwner?.(id);
  if (owner == null) {
    logger.warn("persist: a disk stream's owner is not known; refused (finding 028)", {
      id,
    });
    throw new ConatError(
      "persist: this stream's owner is not known, so it is refused",
      { code: 503 },
    );
  }
  streamOwners.set(id, owner);
  return owner;
}

function runOpenBarrierSync(id: string, dbPath: string): void {
  if (openBarrier == null) {
    throw new ConatError(
      "persist: the open barrier is not configured, so disk-backed streams are refused",
      { code: 503 },
    );
  }
  const owner = ownerForSyncOpen(id);
  armForBarrier(id);
  let result: OpenBarrierResult;
  try {
    result = openBarrier.runSync(dbPath);
  } catch (err) {
    result = { kind: "discovery", path: dbPath, why: `${err}` };
  }
  settleOpenBarrier(id, result, owner);
}

// The persist server, right before it gets the stream for path (resolved,
// as passed to pstream): if that will construct a new connection, run the
// open barrier first, off the main thread.  owner: the logical owner (a
// project id, or "host"), for fairness between owners.
export async function prepareDurableOpen(
  path: string,
  owner: string,
  storeRoot?: string,
): Promise<void> {
  if (cache.info().count[path] != null) {
    // a live connection: what it serves is committed, hence durable
    return;
  }
  if (openBarrier == null) {
    throw new ConatError(
      "persist: the open barrier is not configured, so disk-backed streams are refused",
      { code: 503 },
    );
  }
  // CoCalc Lite: say why at once.  (Without it the check below calls every
  // stream "left mid-write by a crash".)
  const start = startupCheck?.();
  if (start?.ok === false && start.message != null) {
    throw new ConatError(`persist: ${start.message}`, {
      code: "persist_unavailable",
    });
  }
  if (!parked.has(path)) {
    // (the constructor decides; this saves the work before it)
    assertDiskStreamAvailable();
  }
  const id = posix.normalize(path);
  streamOwners.set(id, owner);
  let state = durability?.check(id, owner);
  if (state == "poisoned" && storeRoot != null) {
    // a project poisoned by an EARLIER process (quota at fsync): S-q
    if (await recoverProject(owner, storeRoot)) {
      state = durability?.check(id, owner);
    }
  }
  if (state == "poisoned") throw retryableWriteError("poisoned");
  if (state == "unverified") throw unverifiedStreamError();
  if (state == "needs-check") {
    // poisoned in an earlier boot: a full integrity_check first (§3.2.6)
    await checkAfterReboot(id, `${path}.db`);
  }
  // a dead process left this stream, or another of its project, mid-write:
  // every such file of the project is verified before any is served (H-b,
  // single-flight per project, §3.2.5 (b)); then open normally
  await verifyProjectLeftovers(id, `${path}.db`, owner);
  armForBarrier(id);
  let result: OpenBarrierResult;
  try {
    result = await openBarrier.run(`${path}.db`, owner);
  } catch (err) {
    result = { kind: "discovery", path, why: `${err}` };
  }
  settleOpenBarrier(id, result, owner);
  openBarrierPassed.add(id);
}

// ---------------------------------------------------------------------------
// The keep-open registry (028 B-2, DESIGN §4 items 8-10).  A disk stream whose
// final checkpoint failed WITHOUT a sync error (e.g., its project is at quota)
// is not closed: SQLite's own close would checkpoint again, and a connection
// that is not really closed must stay counted as open for the fence (a
// restore or move must never replace files under it).  It is parked here
// INTACT (options, msgIDs, trash registration), retried with backoff, and
// re-adopted by the next get of its path.  Every transition is one
// synchronous step; a retry re-checks its generation before acting, so an
// adoption always wins over a retry in flight.
export const PARK_RETRY_INITIAL_MS = 5_000;
export const PARK_RETRY_MAX_MS = 5 * 60_000;
interface ParkedStream {
  stream: PersistentStream;
  state: "ownerless" | "retrying";
  generation: number;
  delayMs: number;
  timer?: ReturnType<typeof setTimeout>;
}
const parked = new Map<string, ParkedStream>();
// generations are unique across ALL entries (a re-parked path gets a new
// entry; a stale retry's generation must never equal a later one's)
let parkGeneration = 0;

function parkStream(stream: PersistentStream): void {
  const path = stream.localPath();
  if (path == null) return;
  const existing = parked.get(path);
  const entry: ParkedStream = existing ?? {
    stream,
    state: "ownerless",
    generation: 0,
    delayMs: PARK_RETRY_INITIAL_MS,
  };
  entry.stream = stream;
  entry.state = "ownerless";
  entry.generation = ++parkGeneration;
  parked.set(path, entry);
  logger.warn(
    "persist alert (non-paging): a stream's final checkpoint failed; it stays open and is retried (finding 028)",
    { path, retry_ms: entry.delayMs },
  );
  scheduleParkedRetry(path, entry);
}

function scheduleParkedRetry(path: string, entry: ParkedStream): void {
  if (entry.timer != null) clearTimeout(entry.timer);
  const generation = entry.generation;
  entry.timer = setTimeout(() => {
    entry.timer = undefined;
    attemptParkedClose(path, generation);
  }, entry.delayMs);
  (entry.timer as any).unref?.();
}

// One close attempt for a parked stream, if it is still the same parked
// generation (not re-adopted meanwhile).  True if it closed.
function attemptParkedClose(path: string, generation: number): boolean {
  const entry = parked.get(path);
  if (entry == null || entry.generation !== generation) return false;
  if (entry.state !== "ownerless") return false;
  entry.state = "retrying";
  // (B-3's quota probe would run here, awaited; the generation is
  // re-checked after it before acting.)
  if (parked.get(path) !== entry || entry.generation !== generation) {
    return false;
  }
  const stream = entry.stream;
  const outcome = stream.checkpointOutcome("FULL");
  if (outcome == "poisoned") {
    // never closed in this boot; it stays open and counted (poisonedStreams)
    if (entry.timer != null) clearTimeout(entry.timer);
    parked.delete(path);
    return false;
  }
  if (outcome == "ok" || outcome == "busy") {
    if (entry.timer != null) clearTimeout(entry.timer);
    parked.delete(path);
    stream.finishParkedClose();
    return true;
  }
  entry.state = "ownerless";
  entry.delayMs = Math.min(entry.delayMs * 2, PARK_RETRY_MAX_MS);
  scheduleParkedRetry(path, entry);
  return false;
}

// The next get of a parked path gets the parked object back, intact.
function adoptParked(path: string): PersistentStream | undefined {
  const entry = parked.get(path);
  if (entry == null) return;
  if (entry.timer != null) clearTimeout(entry.timer);
  entry.generation = ++parkGeneration; // a retry in flight now does nothing
  parked.delete(path);
  entry.stream.readopted();
  return entry.stream;
}

// A project fence (fence.ts) attempts the parked closes under it at once,
// instead of waiting for their backoff.
export function retryParkedStreams(under: (path: string) => boolean): void {
  for (const [path, entry] of [...parked]) {
    if (!under(path)) continue;
    attemptParkedClose(path, entry.generation);
  }
}

// tests only: a retry that captured `generation` (e.g. one in flight across
// an adoption and a new park)
export function attemptParkedCloseForTests(path: string, generation: number): boolean {
  return attemptParkedClose(path, generation);
}
export function parkedGenerationForTests(path: string): number | undefined {
  return parked.get(path)?.generation;
}

export function parkedStreamPaths(): string[] {
  return [...parked.keys()];
}

// A stream poisoned in an earlier boot: after a reboot the page cache is gone
// and the disk is the truth, but the device may have damaged the file; a full
// integrity_check (off the main thread) must pass before it is served, and
// only then is its durable record removed.  A failure keeps refusing, with an
// alert (§3.2.6 POST-REBOOT).
const checking = new Map<string, Promise<{ ok: boolean; why?: string }>>();
async function checkAfterReboot(id: string, dbPath: string): Promise<void> {
  if (integrityCheck == null) throw unverifiedStreamError();
  let pending = checking.get(id);
  if (pending == null) {
    const run = integrityCheck;
    pending = (async () => {
      try {
        return await run(dbPath);
      } catch (err) {
        return { ok: false, why: `${err}` };
      }
    })().finally(() => checking.delete(id));
    checking.set(id, pending);
  }
  const result = await pending;
  if (!result.ok) {
    logger.error(
      "PERSIST ALERT: a stream poisoned before the reboot failed its integrity_check; it stays refused (finding 028)",
      { id, why: result.why },
    );
    throw unverifiedStreamError();
  }
  try {
    durability?.clearPostReboot(id);
  } catch (err) {
    logger.warn("persist: could not remove a post-reboot record", {
      id,
      err: `${err}`,
    });
    throw unverifiedStreamError();
  }
  logger.info("persist: integrity_check passed after a poison (finding 028)", {
    id,
  });
}

// The project's leftovers (all of them, this stream's included), verified
// together and once: concurrent opens of any of its streams wait for the
// same verification.  Host-owned streams are verified one by one.
const verifyingProject = new Map<string, Promise<void>>();
async function verifyProjectLeftovers(
  id: string,
  dbPath: string,
  owner: string,
): Promise<void> {
  if (durability == null) return;
  if (owner === "host") {
    if (durability.check(id, owner) == "leftover") await verifyLeftover(id, dbPath);
    return;
  }
  let pending = verifyingProject.get(owner);
  if (pending == null) {
    pending = (async () => {
      const ids = durability!.leftoverIdsOf(owner);
      if (ids == null) {
        logger.warn(
          "persist alert (non-paging): a project's leftover records can't be listed; its streams stay refused (finding 028)",
          { owner },
        );
        throw unverifiedStreamError();
      }
      for (const other of ids) {
        if (durability!.check(other, owner) == "leftover") {
          await verifyLeftover(other, `${other}.db`);
        }
      }
    })().finally(() => verifyingProject.delete(owner));
    verifyingProject.set(owner, pending);
  }
  await pending;
  // a leftover of this stream without an owner in its record (B-1's)
  if (durability.check(id, owner) == "leftover") {
    await verifyLeftover(id, dbPath);
  }
}

// S-q (§3.2.6): only in a process that holds no connection to the files,
// i.e. one whose generation did not write the poison (after an exit-path
// restart); once per project at a time.  True if the project was cleared.
const recoveringProject = new Map<string, Promise<boolean>>();
async function recoverProject(
  owner: string,
  storeRoot: string,
): Promise<boolean> {
  if (owner === "host" || durability == null || projectRecovery == null) {
    return false;
  }
  const writer = durability.projectPoisonGeneration(owner);
  if (writer == null || writer === durability.generation) return false;
  let pending = recoveringProject.get(owner);
  if (pending == null) {
    const run = projectRecovery;
    pending = (async () => {
      let result: { ok: boolean; files?: string[]; why?: string };
      try {
        result = await run(owner, storeRoot);
      } catch (err) {
        result = { ok: false, why: `${err}` };
      }
      if (!result.ok) {
        logger.warn(
          "persist alert (non-paging): S-q could not verify a poisoned project; it stays poisoned (finding 028)",
          { owner, why: result.why },
        );
        return false;
      }
      const cleared = durability!.clearProjectPoison(owner);
      logger.info("persist: S-q verified a poisoned project (finding 028)", {
        owner,
        files: result.files?.length,
        cleared: cleared.length,
      });
      return true;
    })().finally(() => recoveringProject.delete(owner));
    recoveringProject.set(owner, pending);
  }
  return await pending;
}

// One verification at a time per stream (concurrent opens wait for it).
const verifying = new Map<string, Promise<VerifiedEvictionResult>>();

async function verifyLeftover(id: string, dbPath: string): Promise<void> {
  if (verifiedEviction == null) {
    throw unverifiedStreamError();
  }
  let pending = verifying.get(id);
  if (pending == null) {
    const run = verifiedEviction;
    pending = (async () => {
      try {
        return await run(dbPath);
      } catch (err) {
        return { verified: false as const, path: dbPath, why: `${err}` };
      }
    })().finally(() => verifying.delete(id));
    verifying.set(id, pending);
  }
  const result = await pending;
  if (!result.verified) {
    durabilityHealth.verification_failures_total += 1;
    // non-paging, names the stream; no host effect (§3.2.0, §3.2.10)
    logger.warn(
      "persist alert (non-paging): a stream left mid-write could not be verified; it stays refused and is retried (finding 028)",
      { id, path: result.path, why: result.why },
    );
    throw unverifiedStreamError();
  }
  // the page cache now equals the disk: the dead writers' records go
  durability?.clearLeftovers(id);
  logger.info("persist: verified a stream left mid-write (finding 028)", {
    id,
    files: result.files,
  });
}

function unverifiedStreamError(): ConatError {
  return new ConatError(
    "persist: this stream's storage was left mid-write by a crash and is not verified yet; try again later",
    { code: 503 },
  );
}

// After the get that followed prepareDurableOpen: an unused pass (a cache hit
// after all, or a refusal before the construction) must not serve a later
// construction.
export function clearOpenBarrierPass(path: string): void {
  openBarrierPassed.delete(posix.normalize(path));
}

// At a NATURAL exit (the event loop drains), Node's teardown closes every
// live DatabaseSync, however referenced: that close checkpoints, unarmed,
// and for a poisoned file it is exactly the close §3.2.4 forbids.
// process.exit skips it (as do an uncaught exception and a signal's default
// action), and the WAL stays for the next open to recover.  Only for the
// processes that serve disk streams, which opt in at their entry point
// (hub, persist nodes, lite, project-host and its persist daemon): a library
// import or a test runner exits normally.  A worker thread can't use this,
// its exit always closes: disk streams are never opened in one (finding 028
// E-1).
let exitGuardInstalled = false;
const exitWithoutClosing = (): void => {
  if (liveDiskConnections.size == 0) return;
  logger.warn(
    "persist: exiting without closing the open disk streams (finding 028)",
    {
      open: liveDiskConnections.size,
      poisoned: poisonedStreams.size,
    },
  );
  process.exit();
};
// 028 B-3a (DESIGN §3.2.4 (ii), SA F): a persist process without a signal
// path of its own (the hub's persist servers, the forked persist nodes, the
// standalone binary) still dies by a signal's DEFAULT action, which closes
// nothing (good: no checkpoint), but drops the writes still QUEUED for a
// group commit.  This commits them first (each COMMIT is durable), then
// re-raises the signal so its default action ends the process as before.
// A signal that already has a listener is left alone; one that gets a
// listener later is flushed, and then that listener owns the shutdown.
let signalFlushInstalled = false;
export const PERSIST_FLUSH_SIGNALS: NodeJS.Signals[] = ["SIGTERM", "SIGINT", "SIGHUP"];
export function installPersistSignalFlush(): void {
  if (signalFlushInstalled) return;
  signalFlushInstalled = true;
  const handlers = new Map<NodeJS.Signals, () => void>();
  for (const sig of PERSIST_FLUSH_SIGNALS) {
    if (process.listenerCount(sig) > 0) continue;
    const handler = () => {
      try {
        flushAllPersistWrites();
      } catch (err) {
        logger.warn("persist: flush at a signal failed", { sig, err: `${err}` });
      }
      for (const [s, h] of handlers) process.removeListener(s, h);
      // another handler of this process, installed after this one, got the
      // same signal and owns the shutdown (e.g. start-server.ts waiting for
      // its forked children): no re-raise, it would end the process by the
      // default action before that handler finished (SA 3351 A4)
      if (process.listenerCount(sig) > 0) return;
      process.kill(process.pid, sig);
    };
    handlers.set(sig, handler);
    process.once(sig, handler);
  }
}

export function installPersistExitGuard(): void {
  if (exitGuardInstalled) return;
  exitGuardInstalled = true;
  process.on("beforeExit", exitWithoutClosing);
}

export interface PartialInventory {
  // how much space is used by this stream
  bytes: number;
  limits: Partial<Configuration>;
  // number of messages
  count: number;
  // for streams, the seq number up to which this data is valid, i.e.,
  // this data is for all elements of the stream with sequence
  // number <= seq.
  seq: number;
}

export interface StreamSeqBounds {
  oldest_retained_seq?: number;
  newest_retained_seq?: number;
}

export interface StreamCheckpoint {
  seq: number;
  time: number;
  data?: JSONValue;
}

export type StreamCheckpoints = Record<string, StreamCheckpoint>;

export interface CheckpointUpdate {
  name: string;
  seq?: number;
  time?: number;
  data?: JSONValue;
}

export interface Configuration {
  // How many messages may be in a Stream, oldest messages will be removed
  // if the Stream exceeds this size. -1 for unlimited.
  max_msgs: number;

  // Maximum age of any message in the stream,
  // expressed in milliseconds. 0 for unlimited.
  // **Note that max_age is in milliseconds.**
  max_age: number;

  // How big the Stream may be. When the stream size
  // exceeds this, old messages are removed. -1 for unlimited.
  // The size of a message is the sum of the raw uncompressed blob
  // size, the headers json and the key length.
  max_bytes: number;

  // The largest message that will be accepted. -1 for unlimited.
  max_msg_size: number;

  // Attempting to publish a message that causes either of the following
  // two rate limits to be exceeded throws an exception.
  // For dstream, the messages are explicitly rejected and the client
  // gets a "reject" event emitted.  E.g., the terminal running in the project
  // writes [...] when it gets these rejects, indicating that data was dropped.
  // -1 for unlimited
  max_bytes_per_second: number;

  // -1 for unlimited
  max_msgs_per_second: number;

  // old = delete old messages to make room for nw
  // new = refuse writes if they exceed the limits
  discard_policy: "old" | "new";

  // If true (default: false), messages will be automatically deleted after their ttl
  // Use the option {ttl:number of MILLISECONDS} when publishing to set a ttl.
  allow_msg_ttl: boolean;

  // If set, writes are rejected unless all listed header key/value pairs
  // exactly match the message headers.  This is used as a fencing token,
  // e.g. to reject stale writers after a history reset.
  required_headers: JSONValue;

  // description of this table
  desc: JSONValue;
}

const CONFIGURATION = {
  max_msgs: { def: -1, fromDb: parseInt, toDb: (x) => `${parseInt(x)}` },
  max_age: { def: 0, fromDb: parseInt, toDb: (x) => `${parseInt(x)}` },
  max_bytes: { def: -1, fromDb: parseInt, toDb: (x) => `${parseInt(x)}` },
  max_msg_size: { def: -1, fromDb: parseInt, toDb: (x) => `${parseInt(x)}` },
  max_bytes_per_second: {
    def: -1,
    fromDb: parseInt,
    toDb: (x) => `${parseInt(x)}`,
  },
  max_msgs_per_second: {
    def: -1,
    fromDb: parseInt,
    toDb: (x) => `${parseInt(x)}`,
  },
  discard_policy: {
    def: "old",
    fromDb: (x) => `${x}`,
    toDb: (x) => (x == "new" ? "new" : "old"),
  },
  allow_msg_ttl: {
    def: false,
    fromDb: (x) => x == "true",
    toDb: (x) => `${!!x}`,
  },
  required_headers: {
    def: null,
    fromDb: JSON.parse,
    toDb: JSON.stringify,
  },
  desc: {
    def: null,
    fromDb: JSON.parse,
    toDb: JSON.stringify,
  },
};

export const EPHEMERAL_MAX_BYTES = 64 * 1e6;

enum CompressionAlgorithm {
  None = 0,
  Zstd = 1,
}

interface Compression {
  // compression algorithm to use
  algorithm: CompressionAlgorithm;
  // only compress data above this size
  threshold: number;
}

const DEFAULT_COMPRESSION = {
  algorithm: CompressionAlgorithm.Zstd,
  threshold: 1024,
};

// Largest stored message (uncompressed raw data plus headers and key) that
// will be read.  A message is decompressed and sent whole, so an unbounded one
// -- e.g., a runaway notebook output saved as a single 500 MB patch -- made
// every read of its stream stall the shared persist server for seconds.
// Reading such a message fails with 413 instead.  (Writes are not limited
// yet.)  Notebook outputs are capped far below this and blobs at 25 MB, so the
// limit only catches pathological messages.
export const DEFAULT_MAX_PERSIST_MESSAGE_BYTES = 256 * 1024 * 1024;

export function maxPersistMessageBytes(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const value = Number(env.COCALC_PERSIST_MAX_MESSAGE_BYTES);
  return Number.isSafeInteger(value) && value > 0
    ? value
    : DEFAULT_MAX_PERSIST_MESSAGE_BYTES;
}

// A project's persist files live in the project, so the project can change
// them: nothing read from them is trusted.  The limits below bound what any
// stored message can cost the (shared) persist server to read.

// Largest stored headers (serialized JSON) that will be parsed.  Conat message
// headers are at most MAX_MESSAGE_HEADER_BYTES (100 KB), so larger ones were
// not written by this server.
export const MAX_PERSIST_HEADERS_CHARS = 1_000_000;

// Decompressing a stored message produces at most its recorded size (which is
// at least its uncompressed length, see set), and never less than this.
const MIN_DECOMPRESS_LIMIT_BYTES = 64 * 1024;

// The "size" of a stored message whose data is not a BLOB (only a changed
// file has that): over every limit, so it is never read, and a client can
// remove it like any oversized message (resetHistory).
const NOT_A_BLOB_SIZE = Number.MAX_SAFE_INTEGER;

// The size of a stored message, for checking limits before reading it: the
// recorded size, but never less than what is physically stored.  (typeof()
// and length() of a BLOB do not read it.)
const EFFECTIVE_SIZE_SQL = `CASE WHEN typeof(raw) <> 'blob' THEN ${NOT_A_BLOB_SIZE} ELSE MAX(IFNULL(CAST(size AS INTEGER), 0), length(raw) + IFNULL(length(headers), 0) + IFNULL(length(key), 0)) END`;

// SQLite locking mode for the persist database at path.  A project owns the
// -shm file of its databases, which SQLite memory-maps, so it could truncate
// it and crash the whole persist server with SIGBUS.  "exclusive" keeps the
// WAL index in this process's memory instead, but then no other connection
// can open the file while this one has it open.  That is fine for project
// files, which a project-host's single persist server opens, but persist
// servers elsewhere (and tests) share files, so by default only project files
// are exclusive.  COCALC_PERSIST_SQLITE_LOCKING_MODE=normal or =exclusive
// applies one mode to every file.
export function persistSqliteLockingMode(
  path: string,
  env: NodeJS.ProcessEnv = process.env,
): "exclusive" | "normal" {
  const mode = env.COCALC_PERSIST_SQLITE_LOCKING_MODE;
  if (mode === "normal" || mode === "exclusive") {
    return mode;
  }
  return path !== ":memory:" && isProjectOwnedDatabasePath(path)
    ? "exclusive"
    : "normal";
}

// sqlite3_set_authorizer return codes
const SQLITE_OK = 0;
const SQLITE_DENY = 1;

// How long an operation waits for a lock held by another connection to the
// same file.  The API is synchronous, so the whole server waits: keep it short.
export const DEFAULT_PERSIST_SQLITE_BUSY_TIMEOUT_MS = 500;

export function persistSqliteBusyTimeoutMs(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const value = Number(env.COCALC_PERSIST_SQLITE_BUSY_TIMEOUT_MS);
  return env.COCALC_PERSIST_SQLITE_BUSY_TIMEOUT_MS != null &&
    Number.isSafeInteger(value) &&
    value >= 0
    ? value
    : DEFAULT_PERSIST_SQLITE_BUSY_TIMEOUT_MS;
}

function decompressLimit(size: number): number {
  const recorded = Number.isFinite(size) ? size : 0;
  return Math.min(
    maxPersistMessageBytes(),
    Math.max(recorded, MIN_DECOMPRESS_LIMIT_BYTES),
  );
}

function parseStoredHeaders(headers?: string | null) {
  if (!headers) return undefined;
  if (headers.length > MAX_PERSIST_HEADERS_CHARS) {
    throw new ConatError(
      `stored message headers are ${headers.length} characters, over the ${MAX_PERSIST_HEADERS_CHARS} limit`,
      { code: 413 },
    );
  }
  return JSON.parse(headers);
}

// The tables that bound sync document history: the msgID of each accepted
// message, the records a load can start from, each history epoch and the
// loadable segments of the archived ones, and the results of resets by
// operation id.  The schema check accepts them before this server creates
// them, so a server can roll back to this version after a newer one has
// created them.
export const HISTORY_SCHEMA = {
  message_ids: `CREATE TABLE IF NOT EXISTS message_ids (
          seq INTEGER PRIMARY KEY, msg_id TEXT NOT NULL
        )`,
  idx_message_ids_msg_id:
    "CREATE INDEX IF NOT EXISTS idx_message_ids_msg_id ON message_ids(msg_id)",
  history_cuts: `CREATE TABLE IF NOT EXISTS history_cuts (
          seq INTEGER PRIMARY KEY, snapshot_seq INTEGER
        )`,
  history_epochs: `CREATE TABLE IF NOT EXISTS history_epochs (
          id INTEGER PRIMARY KEY,
          epoch INTEGER NOT NULL,
          first_seq INTEGER NOT NULL,
          last_seq INTEGER,
          covered_seq INTEGER,
          seed_seq INTEGER,
          starts_empty INTEGER NOT NULL,
          ids_complete INTEGER NOT NULL,
          archive TEXT,
          kept_records INTEGER NOT NULL DEFAULT 0,
          kept_bytes INTEGER NOT NULL DEFAULT 0,
          dropped_records INTEGER NOT NULL DEFAULT 0,
          dropped_bytes INTEGER NOT NULL DEFAULT 0,
          info_json TEXT,
          time INTEGER NOT NULL
        )`,
  history_segments: `CREATE TABLE IF NOT EXISTS history_segments (
          epoch_id INTEGER NOT NULL,
          first_seq INTEGER NOT NULL,
          last_seq INTEGER NOT NULL,
          cut_seq INTEGER,
          snapshot_seq INTEGER,
          cut_bytes INTEGER NOT NULL,
          suffix_bytes INTEGER NOT NULL,
          records INTEGER NOT NULL,
          PRIMARY KEY (epoch_id, first_seq)
        )`,
  history_ops: `CREATE TABLE IF NOT EXISTS history_ops (
          op_id TEXT PRIMARY KEY, result_json TEXT NOT NULL, time INTEGER NOT NULL
        )`,
} as const;

// The tables the bounded reset work keeps (bounded history plan H1c): the
// stream's live and trash counts, and the ledger of trash left by resets
// (renamed tables, id ranges and cuts, removed in bounded steps).  This
// server only ACCEPTS them (H1c-0), so a server can roll back to it after
// H1c has created them; H1c creates them.
export const RESET_TRASH_SCHEMA = {
  stream_counts: `CREATE TABLE IF NOT EXISTS stream_counts (
          id INTEGER PRIMARY KEY CHECK(id = 1),
          records INTEGER NOT NULL DEFAULT 0,
          bytes INTEGER NOT NULL DEFAULT 0,
          initialized INTEGER NOT NULL DEFAULT 0,
          init_cursor INTEGER,
          init_records INTEGER NOT NULL DEFAULT 0,
          init_bytes INTEGER NOT NULL DEFAULT 0,
          counted_through_seq INTEGER,
          trash_items INTEGER NOT NULL DEFAULT 0,
          trash_records INTEGER NOT NULL DEFAULT 0,
          trash_bytes INTEGER NOT NULL DEFAULT 0,
          trash_unknown_items INTEGER NOT NULL DEFAULT 0
        )`,
  history_trash: `CREATE TABLE IF NOT EXISTS history_trash (
          id INTEGER PRIMARY KEY,
          kind TEXT NOT NULL,
          target TEXT,
          lo INTEGER,
          hi INTEGER,
          cursor INTEGER,
          epoch_id INTEGER,
          records INTEGER NOT NULL,
          bytes INTEGER NOT NULL,
          exact INTEGER NOT NULL,
          removed_records INTEGER NOT NULL DEFAULT 0,
          removed_bytes INTEGER NOT NULL DEFAULT 0,
          time INTEGER NOT NULL
        )`,
} as const;

// Bounded reset work (bounded history plan H1c r4).
//
// A stream's live record and byte counts are kept in stream_counts, updated
// with every write.  A stream from before H1c is counted in bounded steps; an
// open probes at most COUNT_PROBE_RECORDS rows once, and until the count is
// complete, count() is exactly COUNT_PROBE_RECORDS + 1 ("more than that").
export const COUNT_PROBE_RECORDS = 10_000;
// a reset lists the deleted seqs only for a history this small; otherwise
// only `through` (DeleteOperation)
export const RESET_DELETE_LIST_MAX = 10_000;
// (tests may lower it)
function resetDeleteListMax(env: NodeJS.ProcessEnv = process.env): number {
  const value = Number(env.COCALC_PERSIST_RESET_DELETE_LIST_MAX);
  return Number.isSafeInteger(value) && value >= 0
    ? value
    : RESET_DELETE_LIST_MAX;
}
// a reset first runs this many trash steps of its own, before deciding
const RESET_SYNC_TRASH_STEPS = 4;
// every trash item is charged at least this, so none is free
const TRASH_MIN_RECORDS = 1;
const TRASH_MIN_BYTES = 4096;
// what deleting one msg id or cut costs a step's byte budget
const TRASH_ID_ROW_BYTES = 64;

// One budget for one step, passed by reference to every helper of the step:
// none starts with a fresh limit.  A helper takes a row only if both the
// records and bytes left cover it, except the first row of a step that has
// taken nothing yet (so a step always progresses): a step therefore removes
// at most maxTrimRecords rows and maxTrimBytes + one message's bytes.
export interface TrimBudget {
  records: number;
  bytes: number;
  used: boolean;
}

function newTrimBudget(limits: HistoryLimits): TrimBudget {
  return {
    records: limits.maxTrimRecords,
    bytes: limits.maxTrimBytes,
    used: false,
  };
}

// may this budget take one more row of size bytes?  Takes it if so.
function takeRow(budget: TrimBudget, size: number): boolean {
  if (budget.records <= 0) return false;
  if (budget.used && size > budget.bytes) return false;
  budget.records -= 1;
  budget.bytes -= size;
  budget.used = true;
  return true;
}

function budgetLeft(budget: TrimBudget): boolean {
  return budget.records > 0 && (budget.bytes > 0 || !budget.used);
}

// ONE scheduler for the whole process: the streams with trash or counting
// left (deduplicated), one timer, at most TRASH_STEPS_PER_TICK steps a tick,
// round-robin.  Streams whose reset was just refused for pending trash share
// up to TRASH_FOREGROUND_STEPS of them first.  Each step is one synchronous
// transaction, checked against the stream's identity, closing state and
// generation before it runs; close bumps the generation, so nothing selected
// for an old (closed or replaced) stream ever runs.
const TRASH_TICK_MS = 1000;
const TRASH_STEPS_PER_TICK = 8;
const TRASH_FOREGROUND_STEPS = 4;
const TRASH_BLOCKED_MS = 60_000;

interface TrashWorker {
  trashGeneration: number;
  isClosing: () => boolean;
  runTrashStep: () => boolean;
}

const trashQueue = new Map<TrashWorker, number>();
const trashBlocked = new Map<TrashWorker, number>();
let trashTimer: ReturnType<typeof setTimeout> | undefined;
let trashRound = 0;

function registerTrashWork(worker: TrashWorker, blocked = false) {
  trashQueue.set(worker, worker.trashGeneration);
  if (blocked) trashBlocked.set(worker, Date.now() + TRASH_BLOCKED_MS);
  if (trashTimer == null) {
    trashTimer = setTimeout(trashTick, TRASH_TICK_MS);
    trashTimer.unref?.();
  }
}

function unregisterTrashWork(worker: TrashWorker) {
  trashQueue.delete(worker);
  trashBlocked.delete(worker);
}

function rotate<T>(list: T[], by: number): T[] {
  if (list.length == 0) return list;
  const k = by % list.length;
  return [...list.slice(k), ...list.slice(0, k)];
}

function trashTick() {
  trashTimer = undefined;
  const now = Date.now();
  trashRound += 1;
  for (const [worker, until] of trashBlocked) {
    if (until <= now) trashBlocked.delete(worker);
  }
  const all = [...trashQueue.keys()];
  const blocked = rotate(
    all.filter((w) => trashBlocked.has(w)),
    trashRound,
  );
  // the foreground share: TRASH_FOREGROUND_STEPS slots, round-robin among
  // the blocked streams, so a lone blocked stream gets all of them and each
  // of b gets about TRASH_FOREGROUND_STEPS / b (LIMIT-H1C-IMPL-2)
  const picked: TrashWorker[] = [];
  for (let i = 0; blocked.length > 0 && i < TRASH_FOREGROUND_STEPS; i++) {
    picked.push(blocked[i % blocked.length]);
  }
  // then one step each for the others, round-robin: never blocked ones, so
  // the background keeps its slots however many streams are blocked
  for (const w of rotate(
    all.filter((w) => !trashBlocked.has(w)),
    trashRound,
  )) {
    if (picked.length >= TRASH_STEPS_PER_TICK) break;
    picked.push(w);
  }
  // slots the others leave go to blocked streams not yet picked
  for (const w of blocked) {
    if (picked.length >= TRASH_STEPS_PER_TICK) break;
    if (!picked.includes(w)) picked.push(w);
  }
  for (const worker of picked) {
    const generation = trashQueue.get(worker);
    if (
      generation == null ||
      generation !== worker.trashGeneration ||
      worker.isClosing()
    ) {
      unregisterTrashWork(worker);
      continue;
    }
    let done: boolean;
    try {
      done = worker.runTrashStep();
    } catch (err) {
      // e.g. SQLITE_BUSY: the stream keeps its place, and tries next tick
      logger.debug("trash step failed", { err: `${err}` });
      done = false;
    }
    if (done) unregisterTrashWork(worker);
  }
  if (trashQueue.size > 0 && trashTimer == null) {
    trashTimer = setTimeout(trashTick, TRASH_TICK_MS);
    trashTimer.unref?.();
  }
}

// The project-volume reservation (bounded history plan H1c §6; PENDING
// WILLIAM'S DECISION, proposed to be owned by #1246): called before a reset
// commits, with the most new bytes it can add (its seed, plus a bound on the
// WAL for the transaction) and the stream's pending trash.  Returning false
// refuses the reset as "trash-pending" (nothing changes; retry later).  No
// hook: every reset is admitted by the volume (H1c does not claim the volume
// bound itself).
export type ResetAdmissionHook = (info: {
  path: string;
  newBytes: number;
  trash: { items: number; records: number; bytes: number };
}) => boolean;
let resetAdmissionHook: ResetAdmissionHook | undefined;
export function setResetAdmissionHook(hook?: ResetAdmissionHook): void {
  resetAdmissionHook = hook;
}
// the WAL a reset's transaction can add beyond its seed: schema rows, the
// ledger and epoch rows, and pages touched by its bounded steps
const RESET_WAL_BOUND_BYTES = 8 * 1024 * 1024;

// thrown inside a reset's transaction to roll it back as "trash-pending"
class TrashPendingAbort extends Error {}

// for tests
export function trashSchedulerState(): {
  timers: number;
  queued: number;
  blocked: number;
} {
  return {
    timers: trashTimer == null ? 0 : 1,
    queued: trashQueue.size,
    blocked: trashBlocked.size,
  };
}
export function registerTrashWorkForTests(
  worker: TrashWorker,
  blocked = false,
): void {
  registerTrashWork(worker, blocked);
}
export function unregisterTrashWorkForTests(worker: TrashWorker): void {
  unregisterTrashWork(worker);
}
export function runTrashTickForTests(): void {
  if (trashTimer != null) clearTimeout(trashTimer);
  trashTick();
}

// The schema objects this server creates, keyed by name.  Opening a file with
// anything else (triggers, views, other indexes or tables, or a changed
// definition) is refused: such objects run code on every write or change
// query plans, and this server never creates them.
const SCHEMA = {
  messages: `CREATE TABLE IF NOT EXISTS messages (
          seq INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT UNIQUE, time INTEGER NOT NULL, headers TEXT, compress NUMBER NOT NULL, encoding NUMBER NOT NULL, raw BLOB NOT NULL, size NUMBER NOT NULL, ttl NUMBER
          )`,
  idx_messages_key:
    "CREATE INDEX IF NOT EXISTS idx_messages_key ON messages(key)",
  idx_messages_time:
    "CREATE INDEX IF NOT EXISTS idx_messages_time ON messages(time)",
  config: `CREATE TABLE IF NOT EXISTS config (
          field TEXT PRIMARY KEY, value TEXT NOT NULL
        )`,
  stream_metadata: `CREATE TABLE IF NOT EXISTS stream_metadata (
          id INTEGER PRIMARY KEY CHECK(id = 1),
          metadata_json TEXT,
          revision INTEGER NOT NULL DEFAULT 0
        )`,
  stream_checkpoints: `CREATE TABLE IF NOT EXISTS stream_checkpoints (
          name TEXT PRIMARY KEY,
          seq INTEGER NOT NULL,
          time INTEGER NOT NULL,
          data_json TEXT,
          revision INTEGER NOT NULL DEFAULT 0
        )`,
  idx_stream_checkpoints_seq:
    "CREATE INDEX IF NOT EXISTS idx_stream_checkpoints_seq ON stream_checkpoints(seq)",
  ...HISTORY_SCHEMA,
} as const;

function normalizeSchemaSql(sql: string): string {
  return sql
    .replace(/\s+/g, " ")
    .replace(/\s*([(),=])\s*/g, "$1")
    .replace(/^CREATE (TABLE|INDEX) IF NOT EXISTS /i, "CREATE $1 ")
    .trim()
    .toLowerCase();
}

const ARCHIVED_MESSAGES_TABLE = /^messages_archived_\d+(?:_\d+)?$/;
// a message_ids table moved aside by a reset (H1c), removed in bounded steps
const TRASH_MESSAGE_IDS_TABLE = /^message_ids_trash_\d+$/;

// The indexes of the tables that resets rename (H1c): each has a purpose (its
// one column) and an owner (the live table, or a table a reset renamed it
// with).  A renamed table keeps its indexes, under their names, and the
// live table's new ones get a generation suffix, so names never collide.
const PURPOSE_INDEXES: {
  name: RegExp;
  column: string;
  owner: RegExp;
}[] = [
  {
    name: /^idx_messages_key(?:_g\d+)?$/,
    column: "key",
    owner: /^(?:messages|messages_archived_\d+(?:_\d+)?)$/,
  },
  {
    name: /^idx_messages_time(?:_g\d+)?$/,
    column: "time",
    owner: /^(?:messages|messages_archived_\d+(?:_\d+)?)$/,
  },
  {
    name: /^idx_message_ids_msg_id(?:_g\d+)?$/,
    column: "msg_id",
    owner: /^(?:message_ids|message_ids_trash_\d+)$/,
  },
];

// Why an index of a renamed table's family is not exactly one this server
// (or H1c) creates, or undefined if it is: a plain index on its purpose's
// one column, of an owner of that purpose.
function unexpectedPurposeIndex(
  name: string,
  tbl_name: string,
  sql: string | null,
): string | undefined {
  const purpose = PURPOSE_INDEXES.find((p) => p.name.test(name));
  if (purpose == null) return "unexpected";
  if (!purpose.owner.test(tbl_name)) return "unexpected";
  const table =
    tbl_name === "messages" || tbl_name === "message_ids"
      ? tbl_name
      : `"${tbl_name}"`;
  const expected = normalizeSchemaSql(
    `CREATE INDEX ${name} ON ${table}(${purpose.column})`,
  );
  // SQLite stores a renamed table's name quoted, and a created one as written
  const stored = normalizeSchemaSql(sql ?? "");
  if (
    stored === expected ||
    stored ===
      normalizeSchemaSql(
        `CREATE INDEX ${name} ON ${tbl_name}(${purpose.column})`,
      )
  ) {
    return undefined;
  }
  return "changed";
}

export function persistSchemaCheckEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env.COCALC_PERSIST_SCHEMA_CHECK !== "off";
}

// Why a database's schema is not one this server creates, or undefined if it
// is.  Exported for tests.
export function unexpectedPersistSchema(
  objects: {
    type: string;
    name: string;
    tbl_name: string;
    sql: string | null;
  }[],
): string | undefined {
  const expected = new Map(
    Object.entries(SCHEMA).map(([name, sql]) => [
      name,
      normalizeSchemaSql(sql),
    ]),
  );
  const archivedTable = normalizeSchemaSql(SCHEMA.messages);
  const trashIdsTable = normalizeSchemaSql(HISTORY_SCHEMA.message_ids);
  const resetTrash = new Map(
    Object.entries(RESET_TRASH_SCHEMA).map(([name, sql]) => [
      name,
      normalizeSchemaSql(sql),
    ]),
  );
  // at most one index of each purpose per table (H1c)
  const purposes = new Set<string>();
  const ourTables = new Set([
    "messages",
    "config",
    "stream_checkpoints",
    "history_segments",
    "history_ops",
  ]);
  for (const { type, name, tbl_name, sql } of objects) {
    const label = `${type} ${JSON.stringify(String(name).slice(0, 80))}`;
    if (type === "table" && name === "sqlite_sequence") continue;
    if (type === "index" && name.startsWith("sqlite_autoindex_")) {
      if (ourTables.has(tbl_name) || ARCHIVED_MESSAGES_TABLE.test(tbl_name)) {
        continue;
      }
      return `unexpected ${label}`;
    }
    if (type === "table" && ARCHIVED_MESSAGES_TABLE.test(name)) {
      // created by ALTER TABLE messages RENAME TO "<name>" (resetHistory)
      const renamed = normalizeSchemaSql(sql ?? "").replace(
        /^create table "?messages_archived_\d+(?:_\d+)?"?\(/,
        "create table messages(",
      );
      if (renamed === archivedTable) continue;
      return `changed ${label}`;
    }
    if (type === "table" && TRASH_MESSAGE_IDS_TABLE.test(name)) {
      // created by ALTER TABLE message_ids RENAME TO "<name>" (H1c)
      const renamed = normalizeSchemaSql(sql ?? "").replace(
        /^create table "?message_ids_trash_\d+"?\(/,
        "create table message_ids(",
      );
      if (renamed === trashIdsTable) continue;
      return `changed ${label}`;
    }
    if (type === "table" && resetTrash.has(name)) {
      if (normalizeSchemaSql(sql ?? "") === resetTrash.get(name)) continue;
      return `changed ${label}`;
    }
    if (type === "index" && PURPOSE_INDEXES.some((p) => p.name.test(name))) {
      const problem = unexpectedPurposeIndex(name, tbl_name, sql);
      if (problem != null) return `${problem} ${label}`;
      const purpose = `${tbl_name}\u0000${
        PURPOSE_INDEXES.find((p) => p.name.test(name))!.column
      }`;
      if (purposes.has(purpose)) return `duplicate ${label}`;
      purposes.add(purpose);
      continue;
    }
    if (
      (type === "table" || type === "index") &&
      expected.has(name) &&
      (type === "index") === name.startsWith("idx_")
    ) {
      if (normalizeSchemaSql(sql ?? "") === expected.get(name)) continue;
      return `changed ${label}`;
    }
    return `unexpected ${label}`;
  }
  return undefined;
}

export function persistMessageTooLargeError({
  size,
  limit,
  seq,
  epoch,
}: {
  size: number;
  limit: number;
  seq: number;
  // the history epoch it was read in, when known
  epoch?: number;
}): ConatError {
  const err = new ConatError(
    size >= NOT_A_BLOB_SIZE
      ? `stored message ${seq} is corrupt (its data is not stored as bytes), so it cannot be read; an operator must remove it from the stream`
      : `stored message ${seq} is ${size} bytes, over the ${limit} byte limit, so it cannot be read; an operator must remove it from the stream`,
    { code: 413 },
  );
  // which message, so a client can ask for exactly this one to be dealt with
  // (see resetHistory)
  (err as any).oversizedSeq = seq;
  // and in which history: a recovery is only a later one (H1b-4)
  if (typeof epoch == "number") (err as any).oversizedEpoch = epoch;
  return err;
}

export interface ResetHistoryOptions {
  // the new history_epoch is at least this (e.g., an epoch kept elsewhere)
  minEpoch?: number;
  // more settings to record in the metadata, e.g., who reset the history
  settings?: { [key: string]: JSONValue };
  // Only reset if the message with this seq is still in the history and too
  // large to load.  Several clients can see the same oversized message at
  // once; the first reset removes it, so the others change nothing.
  ifOversizedSeq?: number;
  // keep the old messages, in a table of their own, instead of deleting them
  archive?: boolean;
  // Only reset if the stream is still as judged: its newest seq and number of
  // messages (see inventory), and its history epoch.
  ifRevision?: { seq: number; count: number };
  ifInitEpoch?: number;
  // The first message of the new history: a snapshot of the document's value
  // including every message with seq <= coveredSeq.  It is inserted in the
  // same transaction, so there is never an empty history to open.
  seed?: ResetHistorySeed;
  // required with a seed: the stream's newest seq, so the seed covers every
  // message the server accepted ...
  coveredSeq?: number;
  // ... or older than that, if the newer messages cannot be used (a damaged
  // history, reset from the saved file).  Their ids are then reported as
  // excluded by historyInclusion, never as included.
  allowRollback?: boolean;
  // Identifies this reset: a repeated request (e.g., after a lost reply)
  // returns the first result instead of resetting again.
  opId?: string;
  // recorded with the archived epoch, e.g., "oversized" or "damaged"
  reason?: string;
}

export interface ResetHistorySeed {
  encoding: DataEncoding;
  // the encoded patch object, not compressed; it must be a snapshot
  // ({is_snapshot: true, snapshot: string, ...})
  raw: Buffer | Uint8Array;
  // the server adds the new history_epoch
  headers?: { [key: string]: JSONValue };
  msgID?: string;
  // a checkpoint to set at the seed's seq, e.g., latest_snapshot
  checkpoint?: { name: string; data?: JSONValue };
}

export type ResetHistoryRefusal =
  // ifOversizedSeq is gone or not too large
  | "not-oversized"
  // ifRevision, or coveredSeq without allowRollback, is not the stream's
  | "moved"
  | "epoch"
  | "seed-too-large"
  | "seed-invalid"
  // another reset of this stream is in progress on the persist server (see
  // the reset slot in server.ts); nothing was done, try again later
  | "busy"
  // an earlier reset's trash is still being removed (bounded history plan
  // H1c §3.3); nothing was done, and each retry removes some of it
  | "trash-pending";

export interface ResetHistoryResult {
  // false if a condition did not hold; see refused
  reset: boolean;
  // the history epoch now in effect
  history_epoch: number;
  // number of messages deleted or archived (exactly COUNT_PROBE_RECORDS + 1,
  // meaning more than that, while the stream is still being counted)
  count: number;
  countExact?: boolean;
  // name of the table the old messages were archived in
  archive?: string;
  refused?: ResetHistoryRefusal;
  // the seed's seq and what it covers
  seedSeq?: number;
  coveredSeq?: number;
  // the archive: its loadable segments, and the messages that are in no
  // loadable segment, so were removed
  segments?: number;
  dropped?: { records: number; bytes: number };
  // older archived history removed to stay within maxArchiveBytes
  droppedArchived?: { records: number; bytes: number };
  // this opId was already done; this is its result
  repeated?: boolean;
}

// What historyInclusion knows about a msg id:
//  - live: accepted in the current history;
//  - included: accepted in an older epoch, and in the current history's seed;
//  - excluded: accepted in an older epoch, and not in the current seed (a
//    rollback, or a reset without a seed);
//  - absent: never accepted in the epoch asked about;
//  - unknown: the evidence is gone or was never complete (older servers, an
//    expired archive, deleted messages).  Never treat this as absent.
export type InclusionStatus =
  | "live"
  | "included"
  | "excluded"
  | "absent"
  | "unknown";

export interface HistoryInclusion {
  history_epoch: number;
  ids: { [msgID: string]: { status: InclusionStatus; seq?: number } };
}

export interface ArchivedHistoryEpoch {
  epoch: number;
  first_seq: number;
  last_seq: number;
  covered_seq?: number;
  archive?: string;
  kept: { records: number; bytes: number };
  dropped: { records: number; bytes: number };
  info?: JSONValue;
  time: number;
  segments: ArchivedHistorySegment[];
}

// a loadable stretch of archived history: start at the cut (or the empty
// document if cut_seq is undefined) and load through last_seq
export interface ArchivedHistorySegment {
  first_seq: number;
  last_seq: number;
  cut_seq?: number;
  snapshot_seq?: number;
  cut_bytes: number;
  suffix_bytes: number;
  records: number;
}

// tables holding history kept by resetHistory({archive:true})
const ARCHIVED_MESSAGES_PREFIX = "messages_archived_";

// a stored archive table name, which is pasted into SQL: only exactly the
// names this server creates
function archiveTableName(name: unknown): string | undefined {
  return typeof name === "string" && ARCHIVED_MESSAGES_TABLE.test(name)
    ? name
    : undefined;
}

// The checkpoint sync documents set at their latest snapshot (see SyncDoc's
// LATEST_SNAPSHOT_CHECKPOINT): the only checkpoints that are archive cuts.
const SNAPSHOT_CHECKPOINT = "latest_snapshot";

// results of resets kept by opId, so a repeated request gets the first result
const MAX_HISTORY_OPS = 100;
// closed epochs without an archive kept in history_epochs
const MAX_HISTORY_EPOCH_ROWS = 100;
// archived epochs kept per stream (also bounded by maxArchiveBytes)
const MAX_ARCHIVED_EPOCHS = 100;
// charged against maxArchiveBytes for what an archived record and an archive
// table store beyond the message itself (row header, seq/time/size columns,
// index entries; schema and root pages), conservatively
export const ARCHIVE_RECORD_OVERHEAD_BYTES = 128;
export const ARCHIVE_TABLE_OVERHEAD_BYTES = 64 * 1024;

// the size recorded for a message: uncompressed data plus headers and key
function messageSize({
  serializedHeaders,
  raw,
  key,
}: {
  serializedHeaders?: string;
  raw?: Buffer | Uint8Array;
  key?: string;
}): number {
  return (
    (serializedHeaders?.length ?? 0) + (raw?.length ?? 0) + (key?.length ?? 0)
  );
}

// info_json of the open epoch: the newest seq written by a server that
// records msg ids (see verifyIdLedger)
function ledgerInfo(seq: number): string {
  return JSON.stringify({ ledger_seq: seq });
}

// The seed of a reset must be a snapshot patch: the document's whole value.
function isSnapshotPatch(obj: unknown): boolean {
  return (
    obj != null &&
    typeof obj === "object" &&
    !Array.isArray(obj) &&
    (obj as any).is_snapshot === true &&
    typeof (obj as any).snapshot === "string"
  );
}

function epochOf(x: { [key: string]: JSONValue }): number {
  const epoch = x.history_epoch;
  return typeof epoch === "number" && Number.isFinite(epoch) ? epoch : 0;
}

// A stored message as read from the database, before decompression.
export interface StoredRow {
  seq: number;
  key?: string | null;
  time: number;
  compress: CompressionAlgorithm;
  encoding: DataEncoding;
  raw: Buffer;
  headers?: string | null;
  // uncompressed size of raw data plus headers and key
  size: number;
}

// Messages at least this large (uncompressed) are decompressed off the event
// loop.  Callers that read them should bound how many are in flight (the
// persist server admits such replay pages one at a time per slot).
export const ASYNC_DECOMPRESS_MIN_BYTES = 1_000_000;

export async function storedRowToMessage(
  row: StoredRow,
): Promise<StoredMessage> {
  if (!(row.raw instanceof Uint8Array)) {
    // the size of such a row is NOT_A_BLOB_SIZE, but don't rely on callers
    // checking it
    throw persistMessageTooLargeError({
      size: NOT_A_BLOB_SIZE,
      limit: maxPersistMessageBytes(),
      seq: row.seq,
    });
  }
  let raw: Buffer;
  if (row.compress == CompressionAlgorithm.None) {
    raw = row.raw;
  } else if (row.compress == CompressionAlgorithm.Zstd) {
    const limit = decompressLimit(row.size);
    raw =
      row.size >= ASYNC_DECOMPRESS_MIN_BYTES
        ? await decompressAsync(row.raw, limit)
        : decompress(row.raw, limit);
  } else {
    throw Error(`unknown compression ${row.compress}`);
  }
  return {
    seq: row.seq,
    time: row.time * 1000,
    key: row.key != null ? row.key : undefined,
    encoding: row.encoding,
    raw,
    headers: parseStoredHeaders(row.headers),
  };
}

export interface StoredMessage {
  // server assigned positive increasing integer number
  seq: number;
  // server assigned time in ms since epoch
  time: number;
  // user assigned key -- when set all previous messages with that key are deleted.
  key?: string;
  // the encoding used to encode the raw data
  encoding: DataEncoding;
  // arbitrary binary data
  raw: Buffer;
  // arbitrary JSON-able object -- analogue of NATS headers, but anything JSON-able
  headers?: Headers;
}

export interface SetOperation extends StoredMessage {
  op?: undefined;
  msgID?: string;
}

export interface DeleteOperation {
  op: "delete";
  // sequence numbers of deleted messages
  seqs: number[];
  // A history reset: every message with seq <= through is deleted.  Then
  // seqs is listed only for a small history (at most RESET_DELETE_LIST_MAX
  // messages), for clients that don't know through (bounded history plan
  // H1c §2).
  through?: number;
}

export interface MetadataOperation {
  op: "metadata";
  metadata?: JSONValue;
}

export interface CheckpointsOperation {
  op: "checkpoints";
  checkpoints: StreamCheckpoints;
}

export type ChangefeedOperation =
  | SetOperation
  | DeleteOperation
  | MetadataOperation
  | CheckpointsOperation;

export const DEFAULT_ARCHIVE_INTERVAL = 30_000; // 30 seconds

export interface StorageOptions {
  // absolute path to sqlite database file.  This needs to be a valid filename
  // path, and must also be kept under 1000 characters in length so it can be
  // stored in cloud storage.
  path: string;
  // another absolute pat.    If this is given, then (1)
  // it will be copied to path before opening path if it is newer, and (2) a
  // backup will be saved to archive (using sqlite's backup feature) every
  // archiveInteral ms.  NOTE: we actually append ".db" to path and to archive.
  archive?: string;
  // the archive interval, if archive is given.  defaults to DEFAULT_ARCHIVE_INTERVAL
  // Depending on your setup, this is likely your tolerance for data loss in the worst case scenario, e.g.,
  // "loss of the last 30 seconds of TimeTravel edit history".
  archiveInterval?: number;
  // another path which will be written to when the database is closed,
  // but not otherwise. NOTE: '.db' is appended to name.
  // this backup is *NOT* used in any way except as a backup; in particular,
  // it won't be used even if archive and path were both gone.
  backup?: string;

  // if false (the default) do not require sync writes to disk on every set
  sync?: boolean;
  // if set, then data is never saved to disk at all. To avoid using a lot of server
  // RAM there is always a hard cap of at most EPHEMERAL_MAX_BYTES on any ephemeral
  // table, which is enforced on all writes.  Clients should always set max_bytes,
  // possibly as low as they can, and check by reading back what is set.
  ephemeral?: boolean;
  // compression configuration
  compression?: Compression;
}

export const EPHEMERAL_SQLITE_CACHE_KIB_ENV =
  "CONAT_PERSIST_EPHEMERAL_SQLITE_CACHE_KIB";
export const DEFAULT_EPHEMERAL_SQLITE_CACHE_KIB = 256;

type StreamStorageKind = "ephemeral" | "disk";

export interface CacheSizeSummary {
  streams: number;
  min_kib?: number;
  max_kib?: number;
}

const streamLifecycle = {
  opened_total: 0,
  closed_total: 0,
  opened_ephemeral_total: 0,
  closed_ephemeral_total: 0,
  opened_disk_total: 0,
  closed_disk_total: 0,
  open_ephemeral: 0,
  open_disk: 0,
  // 028: a close reached with uncommitted writes queued (a bug: they fail)
  closed_with_queued_writes_total: 0,
  // 087: a write refused because its msgID was used for a different message
  msgid_conflicts_total: 0,
};

const openCacheSizes = {
  ephemeral: new Map<number, number>(),
  disk: new Map<number, number>(),
};

type OpenStreamDiagnostic = {
  kind: StreamStorageKind;
  family: string;
  openedAt: number;
};

const openStreams = new Map<PersistentStream, OpenStreamDiagnostic>();

function streamNameFamily(name: string): string {
  const first = name.split("/")[0] ?? "";
  if (/^lro\./.test(first)) return "lro";
  if (first === "account-feed") return "account-feed";
  if (/^acp-(?:live|preview)-log(?:$|:)/.test(first)) return "acp-log";
  if (/^__dko__/.test(first)) return "dko";
  if (/^__/.test(first)) return "internal";
  return "other";
}

export function classifyPersistentStreamPath(path: string): string {
  const normalized = path.replace(/\\/g, "/");
  const scoped = normalized.match(
    /(?:^|\/)(accounts|projects|hosts)\/[^/]+\/(.+)$/,
  );
  if (scoped) {
    const scope = scoped[1].slice(0, -1);
    return `${scope}:${streamNameFamily(scoped[2])}`;
  }
  const hub = normalized.match(/(?:^|\/)hub\/(.+)$/);
  if (hub) {
    return `hub:${streamNameFamily(hub[1])}`;
  }
  return `other:${streamNameFamily(normalized.split("/").at(-1) ?? "")}`;
}

export function resolveEphemeralSqliteCacheKiB(
  env: NodeJS.ProcessEnv = process.env,
): number | undefined {
  const raw = `${env[EPHEMERAL_SQLITE_CACHE_KIB_ENV] ?? ""}`.trim();
  if (!raw) {
    return undefined;
  }
  if (!/^\d+$/.test(raw)) {
    throw new Error(`${EPHEMERAL_SQLITE_CACHE_KIB_ENV} must be an integer`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > 1_048_576) {
    throw new Error(
      `${EPHEMERAL_SQLITE_CACHE_KIB_ENV} must be between 1 and 1048576`,
    );
  }
  return value;
}

export function effectiveEphemeralSqliteCacheKiB(
  env: NodeJS.ProcessEnv = process.env,
): number {
  return (
    resolveEphemeralSqliteCacheKiB(env) ?? DEFAULT_EPHEMERAL_SQLITE_CACHE_KIB
  );
}

function updateCacheSizeCount(
  kind: StreamStorageKind,
  cacheKiB: number,
  delta: 1 | -1,
): void {
  const counts = openCacheSizes[kind];
  const next = (counts.get(cacheKiB) ?? 0) + delta;
  if (next > 0) {
    counts.set(cacheKiB, next);
  } else {
    counts.delete(cacheKiB);
  }
}

function recordStreamOpen(kind: StreamStorageKind, cacheKiB: number): void {
  writeCounter?.streamOpened(kind);
  streamLifecycle.opened_total += 1;
  streamLifecycle[`opened_${kind}_total`] += 1;
  streamLifecycle[`open_${kind}`] += 1;
  updateCacheSizeCount(kind, cacheKiB, 1);
}

function recordStreamClose(kind: StreamStorageKind, cacheKiB: number): void {
  streamLifecycle.closed_total += 1;
  streamLifecycle[`closed_${kind}_total`] += 1;
  streamLifecycle[`open_${kind}`] -= 1;
  updateCacheSizeCount(kind, cacheKiB, -1);
}

function summarizeCacheSizes(kind: StreamStorageKind): CacheSizeSummary {
  let streams = 0;
  let min_kib: number | undefined;
  let max_kib: number | undefined;
  for (const [cacheKiB, count] of openCacheSizes[kind]) {
    streams += count;
    min_kib = min_kib == null ? cacheKiB : Math.min(min_kib, cacheKiB);
    max_kib = max_kib == null ? cacheKiB : Math.max(max_kib, cacheKiB);
  }
  return { streams, min_kib, max_kib };
}

function summarizeOpenStreams(now: number) {
  const byFamily: Record<string, number> = {};
  const byAge = {
    under_1m: 0,
    from_1m_to_5m: 0,
    from_5m_to_15m: 0,
    from_15m_to_1h: 0,
    from_1h_to_6h: 0,
    over_6h: 0,
  };
  let oldestAgeSeconds = 0;
  for (const { family, openedAt } of openStreams.values()) {
    byFamily[family] = (byFamily[family] ?? 0) + 1;
    const ageMs = Math.max(0, now - openedAt);
    oldestAgeSeconds = Math.max(oldestAgeSeconds, Math.floor(ageMs / 1000));
    if (ageMs < 60_000) byAge.under_1m += 1;
    else if (ageMs < 5 * 60_000) byAge.from_1m_to_5m += 1;
    else if (ageMs < 15 * 60_000) byAge.from_5m_to_15m += 1;
    else if (ageMs < 60 * 60_000) byAge.from_15m_to_1h += 1;
    else if (ageMs < 6 * 60 * 60_000) byAge.from_1h_to_6h += 1;
    else byAge.over_6h += 1;
  }
  return {
    by_family: Object.fromEntries(
      Object.entries(byFamily).sort(([left], [right]) =>
        left.localeCompare(right),
      ),
    ),
    by_age: byAge,
    oldest_age_seconds: oldestAgeSeconds,
  };
}

// persistence for stream of messages with subject
export class PersistentStream extends EventEmitter {
  // Identifies this in-memory copy of an ephemeral stream.  Its contents and
  // seq numbers do not survive a persist server restart, so a client that
  // sees a different instance knows to start over rather than resume from
  // its last seq.  Undefined for disk-backed streams, whose seqs persist.
  readonly instance?: string;
  // A disk-backed stream opened after its project's files were replaced
  // under a fence (fence.ts) reports this as its instance instead, so that
  // clients start over rather than resume from seqs of the old files.
  replacedInstance?: string;
  private readonly options: StorageOptions;
  private readonly db: Database;
  private readonly dbPath?: string;
  private readonly storageKind: StreamStorageKind;
  // messages added by the transaction in progress (for writeCounter)
  private pendingRows = 0;
  private pendingBytes = 0;
  private takeRows = () => {
    const rows = { rows: this.pendingRows, bytes: this.pendingBytes };
    this.pendingRows = this.pendingBytes = 0;
    return rows;
  };
  private readonly sqliteCacheKiB: number;
  // durability (disk-backed streams; finding 028): the id of the stream's
  // records, whether its dirty record exists, and whether a sync error
  // poisoned it
  readonly logicalId?: string;
  // the path, once poisoned (kept: the stream is never torn down)
  poisonedPath?: string;
  private armed = false;
  private poisoned = false;
  // a checkpoint completed since the last batch (028 B-3a fault phase F3)
  private walRestarted = false;
  private walPageBytes = 4096;
  // group commit: the set/setMany requests not committed yet
  private writeQueue: WriteRequest[] = [];
  private flushTimer?:
    | ReturnType<typeof setImmediate>
    | ReturnType<typeof setTimeout>;
  private flushing = false;
  // changes waiting to be emitted, and whether they are being emitted now
  private pendingEmits: ChangefeedOperation[] = [];
  private emitting = false;
  private readonly msgIDs = new TTL({ ttl: 2 * 60 * 1000 });
  private conf: Configuration;
  private throttledBackup?;
  private closing = false;
  private diagnosticsRegistered = false;
  private maintenanceDirty = false;
  private readonly maintenanceHandles = new Map<
    string,
    PersistMaintenanceHandle
  >();

  // close as defined here, before a cache wraps it (re-adoption restores it)
  private readonly closeUnderlying: () => void;

  constructor(options: StorageOptions) {
    super();
    this.closeUnderlying = this.close;
    if (parked.has(options.path)) {
      // a parked connection to this path is still open: never a second one
      throw new ConatError(
        "persist: this stream is still closing; try again",
        { code: 503 },
      );
    }
    openPaths.add(options.path);
    try {
      logger.debug("constructor ", options.path);
      this.setMaxListeners(1000);
      options = { compression: DEFAULT_COMPRESSION, ...options };
      this.options = options;
      this.storageKind = this.options.ephemeral ? "ephemeral" : "disk";
      if (this.options.ephemeral) {
        this.instance = randomId();
      }
      const location = this.options.ephemeral
        ? ":memory:"
        : this.options.path + ".db";
      if (location !== ":memory:") {
        this.dbPath = location;
        assertSafeDatabasePath(location);
        // 028: before anything reads or copies the file
        this.logicalId = posix.normalize(this.options.path);
        this.assertOpenAllowed();
      }
      const copiedArchive = this.initArchive();
      if (location !== ":memory:") {
        // again: initArchive may have written the file
        assertSafeDatabasePath(location);
        // 028 B-2: nothing is served before the files are fsync'd (the
        // server's pass covers it unless initArchive just wrote the file)
        const id = this.logicalId!;
        if (copiedArchive || !openBarrierPassed.delete(id)) {
          openBarrierPassed.delete(id);
          runOpenBarrierSync(id, location);
        }
      }
      // defensive: no writable_schema or other ways to corrupt the file
      const db = createDatabase(location, { defensive: true });
      // the backend counts its commits (backend/conat/persist-write-rate);
      // once poisoned, nothing more runs on the connection (028)
      this.db = this.refuseWhenPoisoned(
        writeCounter?.wrap(db, this.storageKind, this.takeRows) ?? db,
      );
      if (location !== ":memory:") {
        liveDiskConnections.add(this);
      }
      try {
        this.hardenConnection(location);
        if (location !== ":memory:") {
          this.assertExpectedSchema();
        }
      } catch (err) {
        this.closeConnection();
        throw err;
      }
      const configuredCacheKiB = this.options.ephemeral
        ? effectiveEphemeralSqliteCacheKiB()
        : undefined;
      if (configuredCacheKiB != null) {
        this.db.exec(`PRAGMA cache_size=-${configuredCacheKiB}`);
      }
      this.sqliteCacheKiB = this.readSqliteCacheKiB();
      this.initSchema();
      this.disarmIfIdle();
      this.maintenanceDirty = false;
      recordStreamOpen(this.storageKind, this.sqliteCacheKiB);
      openStreams.set(this, {
        kind: this.storageKind,
        family: classifyPersistentStreamPath(this.options.path),
        openedAt: Date.now(),
      });
      this.diagnosticsRegistered = true;
    } catch (err) {
      openPaths.delete(options.path);
      throw err;
    }
  }

  // ---------------------------------------------------------------------
  // Durability (finding 028, DESIGN §3.2.4-§3.2.6)

  isPoisoned = (): boolean => this.poisoned;

  // At open, before anything reads or copies the file: a file poisoned in
  // this boot is refused, and so is one another process left mid-write (a
  // dirty record of another generation), whose state on disk is unknown.
  // For a dead process's record the server's asynchronous open
  // (prepareDurableOpen) runs a verified eviction first, which removes it.
  private assertOpenAllowed = (): void => {
    const path = this.options.path;
    if (!isMainThread) {
      // a worker thread's exit always closes its connections (E-1)
      throw new ConatError(
        "persist: disk-backed streams are not opened in a worker thread",
        { code: 503 },
      );
    }
    if ([...poisonedStreams].some((s) => s.poisonedPath === path)) {
      throw retryableWriteError("poisoned");
    }
    // 028 B-3a: the host's start-up preconditions (records root, NOFILE)
    const start = startupCheck?.();
    if (start != null && !start.ok) {
      throw new ConatError(
        `persist: disk-backed streams are unavailable on this host (${start.reason})`,
        { code: "persist_unavailable" },
      );
    }
    assertDiskStreamAvailable();
    if (durability == null) {
      throw new ConatError(
        "persist: durability records are not configured, so disk-backed streams are refused",
        { code: 503 },
      );
    }
    const state = durability.check(
      this.logicalId!,
      streamOwners.get(this.logicalId!),
    );
    if (state == "poisoned") {
      throw retryableWriteError("poisoned");
    }
    if (state == "unverified" || state == "leftover" || state == "needs-check") {
      // another process may be writing it now, or a dead one left it
      // mid-write; only the server's asynchronous open verifies the latter
      // (prepareDurableOpen), so this construction is refused
      logger.warn(
        "persist: refusing a stream left mid-write by another process (finding 028)",
        { path, state },
      );
      throw unverifiedStreamError();
    }
  };

  // Once poisoned, every statement on the connection throws: no read, no
  // write, no checkpoint, ever (§3.2.4).  Outermost, so it also stops the
  // statements of the write counter.
  private refuseWhenPoisoned = (db: Database): Database => {
    const prepare = db.prepare.bind(db);
    const exec = db.exec.bind(db);
    db.prepare = ((...args: any[]) => {
      if (this.poisoned) throw retryableWriteError("poisoned");
      return (prepare as any)(...args);
    }) as any;
    db.exec = ((sql: string) => {
      if (this.poisoned) throw retryableWriteError("poisoned");
      return exec(sql);
    }) as any;
    return db;
  };

  // Before any operation on a disk-backed stream's files that can consume a
  // sync error -- a write transaction (SQLite can sync inside one, when a
  // cache spill writes the first frames after a WAL restart), a checkpoint,
  // the journal_mode switch, a close -- its dirty record exists (§3.2.6).
  // Throws (a retryable error) if it can't be created: then the operation
  // must not start.
  private armBeforeWrite = (): void => {
    if (this.storageKind != "disk") return;
    if (this.poisoned) throw retryableWriteError("poisoned");
    if (this.armed) return;
    if (durability == null) throw retryableWriteError("unarmed");
    const id = this.logicalId!;
    const holders = armedConnections.get(id) ?? 0;
    if (holders == 0) {
      try {
        durability.arm(id, streamOwners.get(id));
      } catch (err) {
        logger.error("persist: could not create a dirty record (finding 028)", {
          path: this.options?.path,
          err: `${err}`,
        });
        throw retryableWriteError("unarmed");
      }
    }
    armedConnections.set(id, holders + 1);
    this.armed = true;
  };

  // this connection no longer needs the dirty record; it goes once no
  // connection of this process does
  private releaseArm = (): void => {
    if (!this.armed) return;
    this.armed = false;
    const id = this.logicalId!;
    const holders = (armedConnections.get(id) ?? 1) - 1;
    if (holders > 0) {
      armedConnections.set(id, holders);
      return;
    }
    armedConnections.delete(id);
    durability?.disarm(id);
  };

  // At a write idle -- nothing queued, no transaction in flight -- every
  // commit since arming returned OK and is durable: the record goes.
  private disarmIfIdle = (): void => {
    if (
      !this.armed ||
      this.poisoned ||
      this.flushing ||
      this.writeQueue.length > 0 ||
      this.db?.isTransaction
    ) {
      return;
    }
    this.releaseArm();
  };

  // A sync error (§3.2.2 A): synchronously, before anything else runs for
  // this file, it is refused for good in this process, and its dirty record
  // becomes the poisoned-file record, so no later open in this boot serves
  // it either.  The connection is kept open and referenced, never closed.
  private poison = (
    err: unknown,
    where: string,
    extra: Record<string, string> = {},
  ): void => {
    if (this.poisoned) return;
    this.poisoned = true;
    const path = this.options?.path;
    this.poisonedPath = path;
    poisonedStreams.add(this);
    if (this.logicalId != null) {
      durability?.poison(this.logicalId, {
        where,
        errcode: Number((err as any)?.errcode ?? 0),
        ...extra,
      });
    }
    if (this.storageKind == "disk") {
      recordFilePoison(this.logicalId, extra.scope == "project");
    }
    this.trashGeneration += 1;
    unregisterTrashWork(this);
    this.throttledBackup?.cancel?.();
    this.failQueuedWrites("poisoned");
    logger.error(
      "PERSIST FILE POISONED (finding 028): a sync error was returned; the file is refused until it is verified",
      { path, where, err: `${err}`, errcode: (err as any)?.errcode },
    );
    // the FILE is poisoned: every other connection of this process to it too
    // (its record is now the poisoned-file record)
    if (this.logicalId != null) {
      armedConnections.delete(this.logicalId);
      for (const other of openStreams.keys()) {
        if (other !== this && other.logicalId === this.logicalId) {
          other.poisonedByPeer(where);
        }
      }
    }
  };

  // its project was poisoned (Q-F): this connection too, like a sync error
  poisonForProject = (where: string, owner: string): void => {
    if (this.poisoned) return;
    this.poison(
      Object.assign(new Error("project poisoned (Q-F)"), { errcode: 0 }),
      `project:${where}`,
      { scope: "project", owner },
    );
  };

  // another connection of this process to the same file got a sync error
  private poisonedByPeer = (where: string): void => {
    if (this.poisoned) return;
    this.armed = false; // the record was renamed by the peer
    this.poison(
      new ConatError("a sync error on another connection to this file", {
        code: 503,
      }),
      `${where} (another connection)`,
    );
  };

  // after every write transaction (and batch)
  private afterWrite = (): void => {
    this.checkpointIfLarge();
    this.disarmIfIdle();
  };

  // EXPLICIT, CHECKED checkpoints (§4.7): auto-checkpoint is off, because its
  // result is ignored; between batches, once the WAL reaches
  // CHECKPOINT_WAL_PAGES, this runs a PASSIVE checkpoint and checks it.
  private checkpointIfLarge = (): void => {
    if (
      this.storageKind != "disk" ||
      this.poisoned ||
      this.closing ||
      this.db?.isTransaction ||
      this.dbPath == null
    ) {
      return;
    }
    if (
      fileSize(this.dbPath + "-wal") <
      CHECKPOINT_WAL_PAGES * this.walPageBytes
    ) {
      return;
    }
    this.checkpoint("PASSIVE");
  };

  // a checked checkpoint; true if it completed (nothing left in the WAL that
  // was not copied)
  private checkpoint = (mode: "PASSIVE" | "FULL"): boolean =>
    this.checkpointOutcome(mode) == "ok";

  // "ok": everything copied; "busy": a reader held it (no sync error);
  // "error": a non-sync error (e.g., a user at quota: the WAL stays);
  // "unarmed": its dirty record could not be created, so it did not run;
  // "poisoned": a sync error.
  checkpointOutcome = (
    mode: "PASSIVE" | "FULL",
  ): "ok" | "busy" | "error" | "unarmed" | "poisoned" => {
    if (this.poisoned) return "poisoned";
    try {
      this.armBeforeWrite();
    } catch {
      return this.poisoned ? "poisoned" : "unarmed";
    }
    try {
      faultPhase?.("checkpoint", { path: `${this.options?.path}`, mode });
      const result = this.db.prepare(`PRAGMA wal_checkpoint(${mode})`).get() as
        | { busy: number; log: number; checkpointed: number }
        | undefined;
      const complete =
        result != null && !result.busy && result.checkpointed >= result.log;
      if (complete) this.walRestarted = true;
      return complete ? "ok" : "busy";
    } catch (err) {
      if (isSqliteSyncError(err)) {
        this.poison(err, `checkpoint(${mode})`);
      } else {
        // e.g., a user at quota: the WAL stays and the next checkpoint
        // retries (no host effect)
        logger.warn("persist: checkpoint failed", {
          path: this.options?.path,
          mode,
          err: `${err}`,
        });
      }
      return this.poisoned ? "poisoned" : "error";
    }
  };

  // Every changefeed emit goes through here: only after the COMMIT that made
  // the change returned OK (durable), never inside a transaction (§3).
  // All the changes of one commit are queued at once, before the first is
  // delivered; a listener that writes (a sync set, or another mutation)
  // commits at once and its changes are queued after them, delivered by the
  // outermost call, so the changefeed stays in seq order (#139 B1-5).
  private emitChange = (...changes: ChangefeedOperation[]): void => {
    if (this.db?.isTransaction) {
      throw Error("bug: a change emitted inside a transaction");
    }
    this.pendingEmits.push(...changes);
    if (this.emitting) return;
    this.emitting = true;
    try {
      while (this.pendingEmits.length > 0) {
        this.emit("change", this.pendingEmits.shift()!);
      }
    } finally {
      this.emitting = false;
    }
  };

  // Closes the SQLite connection, which checkpoints it: so armed first, and a
  // sync error poisons (the connection is then left open, referenced).  True
  // if it closed.
  private closeConnection = (): boolean => {
    if (this.poisoned) return false;
    try {
      this.armBeforeWrite();
    } catch (err) {
      // can't arm the close's checkpoint: left open until this process
      // exits (it counts as open for the fence)
      logger.error("persist: not closing a database that could not be armed", {
        path: this.options?.path,
        err: `${err}`,
      });
      return false;
    }
    try {
      this.db.close();
    } catch (err) {
      if (isSqliteSyncError(err)) {
        this.poison(err, "close");
      }
      throw err;
    }
    // closed: everything it committed and checkpointed is on disk
    liveDiskConnections.delete(this);
    this.releaseArm();
    detachConnectionWrappers(this.db);
    return true;
  };

  addMaintenanceHandle = (handle: PersistMaintenanceHandle): void => {
    if (this.options.ephemeral || this.closing) return;
    this.maintenanceHandles.set(handle.ownerId, handle);
  };

  private markMaintenanceMutation = (): void => {
    if (this.options.ephemeral || this.closing) return;
    this.maintenanceDirty = true;
    for (const handle of this.maintenanceHandles.values()) {
      try {
        handle.onMutation();
      } catch (err) {
        logger.debug("persist maintenance mutation hook failed", {
          path: this.options.path,
          err,
        });
      }
    }
  };

  // returns whether it copied the archive over the file
  private initArchive = (): boolean => {
    if (!this.options.archive) {
      this.throttledBackup = () => {};
      return false;
    }
    this.throttledBackup = throttle(
      this.backup,
      this.options.archiveInterval ?? DEFAULT_ARCHIVE_INTERVAL,
    );

    const archive = this.options.archive + ".db";
    const archiveAge = age(archive);

    const path = this.options.path + ".db";
    const pathAge = age(path);

    if (archiveAge > pathAge) {
      copyFileSync(archive, path);
      return true;
    }
    return false;
  };

  // Limit what this connection can do, whatever the (untrusted) file holds.
  // Runs before anything reads the database.
  private hardenConnection = (location: string) => {
    // Avoid immediate "database is locked" errors under concurrent access
    // (e.g., jest workers), also for the first read (the schema check).
    this.db.exec(`PRAGMA busy_timeout=${persistSqliteBusyTimeoutMs()}`);
    if (persistSqliteLockingMode(location) === "exclusive") {
      // Before the first read: then SQLite never creates or maps a -shm file
      // (see persistSqliteLockingMode).
      this.db.exec("PRAGMA locking_mode=EXCLUSIVE");
    }
    const limits = (this.db as any).limits;
    if (limits != null) {
      // Never attach another database file, e.g., through a crafted table
      // name.  (This server never attaches or vacuums on these connections.)
      limits.attach = 0;
      // No string, blob or row larger than the largest message we read.
      limits.length = maxPersistMessageBytes() + 16 * 1024 * 1024;
    }
    // Functions with side effects can't run from the file's schema.
    this.db.exec("PRAGMA trusted_schema=OFF");
    // The project can change the file while it is open, e.g., add a trigger
    // after assertExpectedSchema checked it.  This server never uses triggers
    // or views, so refuse anything done from inside one.  SQLite checks this
    // whenever a statement is prepared, and re-prepares statements after any
    // schema change.
    const db = this.db as any;
    if (typeof db.setAuthorizer === "function") {
      db.setAuthorizer(
        (
          _action: number,
          _arg1: string | null,
          _arg2: string | null,
          _dbName: string | null,
          triggerOrView: string | null,
        ) => (triggerOrView == null ? SQLITE_OK : SQLITE_DENY),
      );
    }
  };

  private assertExpectedSchema = () => {
    if (!persistSchemaCheckEnabled()) return;
    const objects = this.db
      .prepare("SELECT type, name, tbl_name, sql FROM sqlite_master")
      .all() as {
      type: string;
      name: string;
      tbl_name: string;
      sql: string | null;
    }[];
    const problem = unexpectedPersistSchema(objects);
    if (problem != null) {
      logger.warn("refusing to open persist database with unexpected schema", {
        path: this.dbPath,
        problem,
      });
      throw new ConatError(
        `this persistent storage was changed outside CoCalc (${problem}), so it cannot be opened`,
        { code: 500 },
      );
    }
  };

  private initSchema = () => {
    if (this.storageKind == "disk") {
      // Durable writes (finding 028): a COMMIT returns only once its WAL
      // frames are synced, and checkpoints run only explicitly, checked
      // (auto-checkpoint ignores their errors).  Refused if not in effect.
      this.db.exec("PRAGMA synchronous=FULL");
      this.db.exec("PRAGMA wal_autocheckpoint=0");
      const synchronous = Number(
        (this.db.prepare("PRAGMA synchronous").get() as any)?.synchronous,
      );
      const autocheckpoint = Number(
        (this.db.prepare("PRAGMA wal_autocheckpoint").get() as any)
          ?.wal_autocheckpoint,
      );
      if (synchronous !== 2 || autocheckpoint !== 0) {
        throw new ConatError(
          `persist: durable mode is not in effect (synchronous=${synchronous}, wal_autocheckpoint=${autocheckpoint}); refusing the stream`,
          { code: 503 },
        );
      }
      this.walPageBytes =
        Number((this.db.prepare("PRAGMA page_size").get() as any)?.page_size) ||
        4096;
      // SQLite reuses the WAL file from its start after a complete checkpoint
      // but never shrinks it, so its size would stay above the checkpoint
      // threshold forever (a checkpoint after every batch: twice the syncs).
      // This truncates it, when the WAL restarts, below the threshold, so the
      // file is that large again only once that many pages were written.
      this.db.exec(
        `PRAGMA journal_size_limit=${(CHECKPOINT_WAL_PAGES / 2) * this.walPageBytes}`,
      );
      // Switching a file into WAL mode writes and syncs it (a no-op on a file
      // already in WAL mode); it can't run in a transaction, so it is armed
      // on its own, at every open.
      this.armBeforeWrite();
    }
    // WAL, so readers and a writer can use the file at once (see also
    // busy_timeout in hardenConnection).
    this.db.prepare("PRAGMA journal_mode=WAL").run();

    // Every write of the open in ONE transaction (no autocommits; 028 site
    // (b')).
    const changes: ChangefeedOperation[] = [];
    this.runTransaction(() => {
      this.createMessagesTable();
      this.db.prepare(SCHEMA.config).run();
      this.db.prepare(SCHEMA.stream_metadata).run();
      this.db.prepare(SCHEMA.stream_checkpoints).run();
      this.db.prepare(SCHEMA.idx_stream_checkpoints_seq).run();
      for (const [name, sql] of Object.entries(HISTORY_SCHEMA)) {
        if (name === "idx_message_ids_msg_id") {
          this.ensurePurposeIndex("message_ids", "msg_id", name);
        } else {
          this.db.prepare(sql).run();
        }
      }
      for (const sql of Object.values(RESET_TRASH_SCHEMA)) {
        this.db.prepare(sql).run();
      }
      this.applyConfig(this.readConfig(), changes);
      this.ensureCurrentEpoch();
      this.ensureCounts();
    });
    // nobody listens yet; emitted anyway, after the COMMIT
    this.emitChange(...changes);
    if (!this.runTrashStep()) registerTrashWork(this);
  };

  // ---------------------------------------------------------------------
  // Live counts (H1c §1)

  private countsRow = (): {
    records: number;
    bytes: number;
    initialized: number;
    init_cursor: number | null;
    init_records: number;
    init_bytes: number;
    counted_through_seq: number | null;
    trash_items: number;
    trash_records: number;
    trash_bytes: number;
    trash_unknown_items: number;
  } => this.db.prepare("SELECT * FROM stream_counts WHERE id=1").get() as any;

  // On open: the row, once per stream lifetime with one bounded probe; and a
  // count left stale by an older server's writes (a rollback window: it
  // inserted past counted_through_seq) is counted again, in steps.
  private ensureCounts = (): void => {
    const newest = this.nextSeq() - 1;
    const row = this.db
      .prepare(
        "SELECT initialized, counted_through_seq FROM stream_counts WHERE id=1",
      )
      .get() as
      | { initialized: number; counted_through_seq: number | null }
      | undefined;
    if (row == null) {
      const probe = this.db
        .prepare(
          "SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS b FROM (SELECT size FROM messages ORDER BY seq LIMIT ?)",
        )
        .get(COUNT_PROBE_RECORDS + 1) as { n: number; b: number };
      if (probe.n <= COUNT_PROBE_RECORDS) {
        this.db
          .prepare(
            "INSERT INTO stream_counts(id, records, bytes, initialized, counted_through_seq) VALUES (1, ?, ?, 1, ?)",
          )
          .run(probe.n, probe.b, newest);
      } else {
        this.db
          .prepare(
            "INSERT INTO stream_counts(id, initialized, init_cursor) VALUES (1, 0, 0)",
          )
          .run();
      }
      return;
    }
    if (row.initialized === 1 && row.counted_through_seq !== newest) {
      logger.debug(
        "stream counts are stale (written by another server); counting again",
        {
          path: this.dbPath,
        },
      );
      this.db
        .prepare(
          "UPDATE stream_counts SET initialized=0, init_cursor=0, init_records=0, init_bytes=0 WHERE id=1",
        )
        .run();
    }
  };

  // a live message was written (insertMessage)
  private countAdded = (seq: number, size: number): void => {
    this.db
      .prepare(
        "UPDATE stream_counts SET records=records+1, bytes=bytes+?, counted_through_seq=? WHERE id=1 AND initialized=1",
      )
      .run(size, seq);
  };

  // live messages were deleted: while counting, only those at or below the
  // cursor were counted already.  Never below 0.
  private countRemoved = (rows: { seq: number; size?: number }[]): void => {
    if (rows.length == 0) return;
    const c = this.db
      .prepare("SELECT initialized, init_cursor FROM stream_counts WHERE id=1")
      .get() as { initialized: number; init_cursor: number | null } | undefined;
    if (c == null) return;
    let n = 0;
    let b = 0;
    for (const row of rows) {
      if (c.initialized !== 1 && !(row.seq <= (c.init_cursor ?? 0))) continue;
      n += 1;
      b += Number(row.size ?? 0);
    }
    if (n == 0) return;
    if (c.initialized === 1) {
      this.db
        .prepare(
          "UPDATE stream_counts SET records=MAX(0, records-?), bytes=MAX(0, bytes-?) WHERE id=1",
        )
        .run(n, b);
    } else {
      this.db
        .prepare(
          "UPDATE stream_counts SET init_records=MAX(0, init_records-?), init_bytes=MAX(0, init_bytes-?) WHERE id=1",
        )
        .run(n, b);
    }
  };

  // the number of live messages: exact once counted, else exactly
  // COUNT_PROBE_RECORDS + 1 (more than that)
  liveCount = (): number => {
    const c = this.countsRow();
    return c?.initialized === 1 ? Number(c.records) : COUNT_PROBE_RECORDS + 1;
  };
  liveCountExact = (): boolean => this.countsRow()?.initialized === 1;
  // their bytes: exact once counted, else what is counted so far
  liveBytes = (): number => {
    const c = this.countsRow();
    return c?.initialized === 1 ? Number(c.bytes) : Number(c?.init_bytes ?? 0);
  };

  // one bounded part of counting a stream from before H1c
  private stepCount = (budget: TrimBudget): boolean => {
    const c = this.countsRow();
    if (c == null || c.initialized === 1) return true;
    const cursor = Number(c.init_cursor ?? 0);
    let last = cursor;
    let n = 0;
    let b = 0;
    let more = false;
    for (const row of this.db
      .prepare(
        "SELECT seq, size FROM messages WHERE seq > ? ORDER BY seq LIMIT ?",
      )
      .iterate(
        cursor,
        Math.max(1, Math.min(budget.records, 10_000) + 1),
      ) as Iterable<{
      seq: number;
      size: number;
    }>) {
      // counting reads only the row's size, not its data
      if (!takeRow(budget, TRASH_ID_ROW_BYTES)) {
        more = true;
        break;
      }
      last = Number(row.seq);
      n += 1;
      b += Number(row.size);
    }
    if (!more && n > 0 && !budgetLeft(budget)) {
      // the budget ended exactly here: whether rows remain is for next time
      more =
        this.db
          .prepare("SELECT 1 FROM messages WHERE seq > ? LIMIT 1")
          .get(last) != null;
    }
    if (more) {
      this.db
        .prepare(
          "UPDATE stream_counts SET init_cursor=?, init_records=init_records+?, init_bytes=init_bytes+? WHERE id=1",
        )
        .run(last, n, b);
      return false;
    }
    this.db
      .prepare(
        "UPDATE stream_counts SET records=init_records+?, bytes=init_bytes+?, initialized=1, init_cursor=NULL, init_records=0, init_bytes=0, counted_through_seq=? WHERE id=1",
      )
      .run(n, b, this.nextSeq() - 1);
    return true;
  };

  // ---------------------------------------------------------------------
  // Trash (H1c §3, §4)

  trashGeneration = 0;

  // pending trash, from the stored running totals (never re-summed)
  private trashTotals = () => {
    const c = this.countsRow();
    return {
      items: Number(c?.trash_items ?? 0),
      records: Number(c?.trash_records ?? 0),
      bytes: Number(c?.trash_bytes ?? 0),
      unknown: Number(c?.trash_unknown_items ?? 0),
    };
  };

  // Record a trash item and charge it (at least the minimum).  An unknown
  // item counts as at least the cap until it is gone.
  private addTrash = (item: {
    kind: "messages" | "ids" | "cuts";
    target?: string;
    lo?: number;
    hi?: number;
    epoch_id?: number;
    records: number;
    bytes: number;
    exact: boolean;
  }): void => {
    const records = Math.max(TRASH_MIN_RECORDS, item.records);
    const bytes = Math.max(TRASH_MIN_BYTES, item.bytes);
    this.db
      .prepare(
        "INSERT INTO history_trash(kind, target, lo, hi, cursor, epoch_id, records, bytes, exact, time) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        item.kind,
        item.target ?? null,
        item.lo ?? null,
        item.hi ?? null,
        item.lo ?? null,
        item.epoch_id ?? null,
        records,
        bytes,
        item.exact ? 1 : 0,
        Date.now(),
      );
    this.db
      .prepare(
        "UPDATE stream_counts SET trash_items=trash_items+1, trash_records=trash_records+?, trash_bytes=trash_bytes+?, trash_unknown_items=trash_unknown_items+? WHERE id=1",
      )
      .run(records, bytes, item.exact ? 0 : 1);
  };

  // An item is gone: subtract exactly what it was charged (its synthetic
  // minimum included), never below 0, and credit what was removed to its
  // epoch's dropped counts if that row still exists.
  private finishTrash = (item: {
    id: number;
    records: number;
    bytes: number;
    exact: number;
    epoch_id: number | null;
    removed_records: number;
    removed_bytes: number;
    kind: string;
  }): void => {
    this.db.prepare("DELETE FROM history_trash WHERE id=?").run(item.id);
    this.db
      .prepare(
        "UPDATE stream_counts SET trash_items=MAX(0, trash_items-1), trash_records=MAX(0, trash_records-?), trash_bytes=MAX(0, trash_bytes-?), trash_unknown_items=MAX(0, trash_unknown_items-?) WHERE id=1",
      )
      .run(item.records, item.bytes, item.exact ? 0 : 1);
  };

  // delete up to the budget's rows of [cursor, hi] from table (message_ids or
  // history_cuts: seq is the primary key); true when none are left
  private trimRange = (
    table: "message_ids" | "history_cuts",
    item: {
      id: number;
      cursor: number | null;
      lo: number | null;
      hi: number | null;
    },
    budget: TrimBudget,
  ): { done: boolean; removed: number } => {
    const lo = Number(item.cursor ?? item.lo ?? 0);
    const hi = Number(item.hi ?? 0);
    let removed = 0;
    while (budgetLeft(budget)) {
      const rows = this.db
        .prepare(
          `SELECT seq FROM ${table} WHERE seq >= ? AND seq <= ? ORDER BY seq LIMIT ?`,
        )
        .all(lo, hi, Math.max(1, Math.min(budget.records, 1000))) as {
        seq: number;
      }[];
      if (rows.length == 0) return { done: true, removed };
      let last: number | undefined;
      for (const row of rows) {
        if (!takeRow(budget, TRASH_ID_ROW_BYTES)) break;
        last = Number(row.seq);
      }
      if (last == null) break;
      const n = Number(
        this.db
          .prepare(`DELETE FROM ${table} WHERE seq >= ? AND seq <= ?`)
          .run(lo, last).changes,
      );
      removed += n;
      this.db
        .prepare(
          "UPDATE history_trash SET cursor=?, removed_records=removed_records+? WHERE id=?",
        )
        .run(last + 1, n, item.id);
      item.cursor = last + 1;
      if (last >= hi) return { done: true, removed };
      return { done: false, removed };
    }
    return { done: false, removed };
  };

  // One step: counting, the archives (trimArchivedHistory), then the
  // ledger's items, oldest first, all within ONE budget.  Done when nothing
  // of any kind is left.
  private stepTrash = (budget: TrimBudget): boolean => {
    const limits = historyLimits();
    let done = this.stepCount(budget);
    if (!budgetLeft(budget)) return false;
    const trimmed = this.trimArchivedHistory(limits, budget);
    if (!trimmed.done) done = false;
    for (const item of this.db
      .prepare(
        "SELECT id, kind, target, lo, hi, cursor, epoch_id, records, bytes, exact, removed_records, removed_bytes FROM history_trash ORDER BY id",
      )
      .all() as any[]) {
      if (item.kind === "messages") {
        // a renamed messages table, or an archive's unindexed remainder:
        // trimArchivedHistory removes it; it is gone once its table is, or,
        // for an archive still kept, once nothing older than its first
        // segment is left
        const table = archiveTableName(item.target);
        const exists =
          table != null &&
          this.db
            .prepare(
              "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",
            )
            .get(table) != null;
        let gone = !exists;
        if (exists) {
          const kept = this.db
            .prepare(
              "SELECT (SELECT MIN(first_seq) FROM history_segments AS s WHERE s.epoch_id = e.id) AS lo FROM history_epochs AS e WHERE e.archive=?",
            )
            .get(table) as { lo: number | null } | undefined;
          gone =
            kept?.lo != null &&
            this.db
              .prepare(`SELECT 1 FROM "${table}" WHERE seq < ? LIMIT 1`)
              .get(kept.lo) == null;
        }
        if (gone) {
          this.finishTrash(item);
        } else {
          done = false;
        }
        continue;
      }
      if (!budgetLeft(budget)) {
        done = false;
        break;
      }
      const table = item.kind === "ids" ? "message_ids" : "history_cuts";
      const { done: itemDone } = this.trimRange(table, item, budget);
      if (itemDone) {
        this.finishTrash(item);
      } else {
        done = false;
      }
    }
    return done;
  };

  // one step in its own transaction; true when nothing is left
  runTrashStep = (): boolean => {
    if (this.closing) return true;
    const done = this.runTransaction(() =>
      this.stepTrash(newTrimBudget(historyLimits())),
    );
    return done;
  };

  // The history epoch in effect: the fence's, or the metadata's if higher.
  // The history epoch in effect, for answers that do not open a reset.
  historyEpochNow = (): number => this.currentEpoch();

  private currentEpoch = (): number => {
    const fence = isPlainRecord(this.conf?.required_headers)
      ? this.conf.required_headers
      : {};
    const metadata = this.getMetadata();
    const settings =
      isPlainRecord(metadata) && isPlainRecord(metadata.settings)
        ? metadata.settings
        : {};
    return Math.max(epochOf(settings), epochOf(fence));
  };

  // the seq the next message will get
  private nextSeq = (): number => {
    const row = this.db
      .prepare("SELECT seq FROM sqlite_sequence WHERE name='messages'")
      .get() as { seq?: number } | undefined;
    return Number(row?.seq ?? 0) + 1;
  };

  // The row of history_epochs describing the current history.  A stream from
  // before this server either is empty (so its ids are complete from now on),
  // or has messages whose ids were never recorded.
  private ensureCurrentEpoch = (): void => {
    if (
      this.db
        .prepare("SELECT id FROM history_epochs WHERE last_seq IS NULL")
        .get() != null
    ) {
      this.verifyIdLedger({ epoch: true });
      return;
    }
    const { first } = this.db
      .prepare("SELECT MIN(seq) AS first FROM messages")
      .get() as { first: number | null };
    const empty = first == null;
    this.db
      .prepare(
        "INSERT INTO history_epochs(epoch, first_seq, starts_empty, ids_complete, info_json, time) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(
        this.currentEpoch(),
        empty ? this.nextSeq() : first,
        // nothing was deleted from its start, so it can be loaded from the
        // empty document
        empty || first === 1 ? 1 : 0,
        empty ? 1 : 0,
        ledgerInfo(this.nextSeq() - 1),
        Date.now(),
      );
  };

  // The current epoch's ids are complete only if every message in it was
  // written by a server that records ids.  An older server can open this
  // database (H1a0 accepts the tables) and write messages without their ids,
  // so the open epoch records the newest seq written by this code
  // (ledger_seq).  If the stream has moved past it -- or its epoch was
  // changed elsewhere -- the ids are incomplete, and absence is never
  // claimed for that epoch.  Checked on open, before each write, and when
  // the epoch is closed.
  private verifyIdLedger = ({ epoch }: { epoch?: boolean } = {}): void => {
    const row = this.db
      .prepare(
        "SELECT id, epoch, first_seq, ids_complete, info_json FROM history_epochs WHERE last_seq IS NULL",
      )
      .get() as
      | {
          id: number;
          epoch: number;
          first_seq: number;
          ids_complete: number;
          info_json: string | null;
        }
      | undefined;
    if (row == null || row.ids_complete !== 1) return;
    let ledger = row.first_seq - 1;
    try {
      const info = JSON.parse(row.info_json ?? "null");
      if (Number.isSafeInteger(info?.ledger_seq)) ledger = info.ledger_seq;
    } catch {}
    if (
      this.nextSeq() - 1 > ledger ||
      (epoch && row.epoch !== this.currentEpoch())
    ) {
      this.db
        .prepare("UPDATE history_epochs SET ids_complete=0 WHERE id=?")
        .run(row.id);
    }
  };

  private createMessagesTable = () => {
    // time is in *seconds* since the epoch, since that is standard for sqlite.
    // ttl is in milliseconds.
    this.db.prepare(SCHEMA.messages).run();
    this.ensurePurposeIndex("messages", "key", "idx_messages_key");
    this.ensurePurposeIndex("messages", "time", "idx_messages_time");
  };

  // The index of table on column, unless it has one (under any name of its
  // purpose: a reset may have given the live table a generation-suffixed
  // one, H1c).  A free name: the base name, else the next generation.
  private ensurePurposeIndex = (
    table: "messages" | "message_ids",
    column: string,
    base: string,
  ) => {
    const indexes = this.db
      .prepare(
        "SELECT name, tbl_name FROM sqlite_master WHERE type='index' AND (name = ? OR name LIKE ?)",
      )
      .all(base, `${base}_g%`) as { name: string; tbl_name: string }[];
    if (indexes.some((i) => i.tbl_name === table)) return;
    const taken = new Set(indexes.map((i) => i.name));
    let name = base;
    for (let g = 1; taken.has(name); g++) name = `${base}_g${g}`;
    this.db.prepare(`CREATE INDEX ${name} ON ${table}(${column})`).run();
  };

  private readSqliteCacheKiB = (): number => {
    const cacheRow = this.db.prepare("PRAGMA cache_size").get() as
      | { cache_size?: number }
      | undefined;
    const cacheSize = Number(cacheRow?.cache_size);
    if (!Number.isFinite(cacheSize)) {
      return 0;
    }
    if (cacheSize <= 0) {
      return Math.abs(cacheSize);
    }
    const pageRow = this.db.prepare("PRAGMA page_size").get() as
      | { page_size?: number }
      | undefined;
    const pageSize = Number(pageRow?.page_size);
    return Number.isFinite(pageSize)
      ? Math.ceil((cacheSize * pageSize) / 1024)
      : 0;
  };

  diagnosticSqliteFootprint = () => {
    const pageCount = Number(
      (
        this.db.prepare("PRAGMA page_count").get() as
          | { page_count?: number }
          | undefined
      )?.page_count ?? 0,
    );
    const freePageCount = Number(
      (
        this.db.prepare("PRAGMA freelist_count").get() as
          | { freelist_count?: number }
          | undefined
      )?.freelist_count ?? 0,
    );
    const pageSize = Number(
      (
        this.db.prepare("PRAGMA page_size").get() as
          | { page_size?: number }
          | undefined
      )?.page_size ?? 0,
    );
    const fileBytes = this.dbPath ? fileSize(this.dbPath) : 0;
    const walBytes = this.dbPath ? fileSize(`${this.dbPath}-wal`) : 0;
    const shmBytes = this.dbPath ? fileSize(`${this.dbPath}-shm`) : 0;
    return {
      kind: this.storageKind,
      page_bytes: pageCount * pageSize,
      live_page_bytes: Math.max(0, pageCount - freePageCount) * pageSize,
      freelist_bytes: freePageCount * pageSize,
      file_bytes: fileBytes,
      wal_bytes: walBytes,
      shm_bytes: shmBytes,
      message_bytes: this.totalSize(),
      messages: this.length,
    };
  };

  isClosing = (): boolean => this.closing;

  // The local path of the database (without .db); undefined once closed.
  localPath = (): string | undefined => this.options?.path;

  close = () => {
    const path = this.options?.path;
    if (path == null || this.closing) {
      return;
    }
    if (this.poisoned) {
      // never closed in this process: closing checkpoints, and would copy
      // pages that may be gone from the disk into the database (§3.2.4); it
      // stays open, referenced (poisonedStreams) and counted for the fence
      return;
    }
    if (this.writeQueue.length > 0) {
      // a caller that bypassed atWriteIdle (releaseDurably/closeDurably):
      // nothing of these requests was committed, so they fail and are sent
      // again (§4.5)
      streamLifecycle.closed_with_queued_writes_total += 1;
      logger.error("persist: closing a stream with uncommitted writes", {
        path,
        queued: this.writeQueue.length,
      });
      this.failQueuedWrites("closing");
    }
    // a final checked checkpoint, armed (§4.8): a sync error poisons, and
    // then nothing is closed or torn down.  Any other failure (e.g., a user
    // at quota: SQLite's own close would checkpoint again and fail the same
    // way) keeps the connection open and INTACT, counted as open for the
    // fence, and retried later; the next get re-adopts it (§4.8-§4.10).
    if (this.db != null && this.storageKind == "disk") {
      const outcome = this.checkpointOutcome("FULL");
      if (this.poisoned) return;
      if (outcome == "error" || outcome == "unarmed") {
        parkStream(this);
        return;
      }
    }
    this.finishClose(path);
  };

  // The owner whose write budget this stream's transactions spend (028
  // B-3a): disk streams, once open (the open-time writes are not charged).
  private budgetOwner = (): string | undefined => {
    if (this.storageKind != "disk" || !this.diagnosticsRegistered) return;
    return streamOwners.get(this.logicalId!) ?? "host";
  };

  // The connection's durability PRAGMAs, read back (undefined if poisoned
  // or unreadable).  Diagnostics only.
  readDurabilityPragmas = ():
    | { synchronous: number; walAutocheckpoint: number }
    | undefined => {
    if (this.poisoned || this.db == null) return;
    try {
      return {
        synchronous: Number(
          (this.db.prepare("PRAGMA synchronous").get() as any)?.synchronous,
        ),
        walAutocheckpoint: Number(
          (this.db.prepare("PRAGMA wal_autocheckpoint").get() as any)
            ?.wal_autocheckpoint,
        ),
      };
    } catch {
      return;
    }
  };

  // A parked stream's retry checkpointed it: now the real close.
  finishParkedClose = (): void => {
    const path = this.options?.path;
    if (path == null || this.closing || this.poisoned) return;
    this.finishClose(path);
  };

  // A parked stream handed out again by the cache: its own close again (the
  // cache's wrapper of the previous reference is spent).
  readopted = (): void => {
    this.close = this.closeUnderlying;
  };

  // The rest of a close, once the final checkpoint is done: the real
  // db.close() and the teardown (only if it really closed, or for an
  // ephemeral stream).
  private finishClose = (path: string): void => {
    if (this.storageKind == "disk") faultPhase?.("close", { path });
    this.closing = true;
    // the restore fence and every close: nothing of this stream's trash work
    // runs after this, even if already selected for a tick (H1c §5)
    this.trashGeneration += 1;
    unregisterTrashWork(this);
    logger.debug("close ", path);
    this.throttledBackup?.cancel?.();
    let keepOpen = false;
    try {
      if (this.db != null) {
        // This must remain synchronous. refCacheSync removes the stream from
        // its cache as soon as close returns; yielding here allowed the same
        // SQLite path to reopen while this connection was still checkpointing
        // and closing. A full VACUUM on every disconnect was also unnecessary
        // churn and expanded the native SQLite failure surface.
        if (this.storageKind != "disk") {
          try {
            this.db.prepare("PRAGMA wal_checkpoint(FULL)").run();
          } catch (err) {
            logger.debug("WARNING: error checkpointing database on close", {
              path,
              err,
            });
          }
        }
        let closed = false;
        try {
          closed = this.closeConnection();
        } catch (err) {
          logger.warn("WARNING: error closing database", { path, err });
        }
        if (this.poisoned) {
          keepOpen = true;
          return;
        }
        if (!closed) {
          // it may still be open: never fenced as closed (fence.ts), and
          // referenced, so it is not closed by garbage collection either
          if (this.storageKind === "disk") {
            unclosedDiskPaths.add(path);
            unclosedStreams.add(this);
          }
        } else {
          this.backupClosedDatabase();
          for (const handle of this.maintenanceHandles.values()) {
            try {
              handle.onFinalClose(this.maintenanceDirty);
            } catch (err) {
              logger.debug("persist maintenance close hook failed", {
                path,
                err,
              });
            }
          }
        }
      }
    } finally {
      if (!keepOpen) {
        // @ts-ignore
        delete this.options;
        this.msgIDs?.clear();
        // @ts-ignore
        delete this.msgIDs;
        this.maintenanceHandles.clear();
        openPaths.delete(path);
        if (this.diagnosticsRegistered) {
          openStreams.delete(this);
          recordStreamClose(this.storageKind, this.sqliteCacheKiB);
          this.diagnosticsRegistered = false;
        }
      }
    }
  };

  private backupClosedDatabase = (): void => {
    if (!this.dbPath) return;
    for (const destination of [this.options.archive, this.options.backup]) {
      if (!destination) continue;
      const dest = destination + ".db";
      try {
        // getStream creates these directories before opening the database.
        // Synchronous copies keep close atomic with respect to refCacheSync.
        assertSafeDatabasePath(this.dbPath);
        copyFileSync(this.dbPath, dest);
      } catch (err) {
        logger.warn("error creating backup while closing database", {
          source: this.dbPath,
          destination: dest,
          err,
        });
      }
    }
  };

  private backup = reuseInFlight(async (path?: string): Promise<void> => {
    if (this.options == null) {
      // can happen due to this.throttledBackup.
      return;
    }
    // reuseInFlight since probably doing a backup on top
    // of itself would corrupt data.
    if (path === undefined && !this.options.archive) {
      return;
    }
    if (!this.dbPath) {
      return;
    }
    const dest = (path ?? this.options.archive) + ".db";
    //console.log("backup", { path });
    try {
      await ensureContainingDirectoryExists(dest);
      if (this.closing) return;
      assertSafeDatabasePath(this.dbPath);
      copyFileSync(this.dbPath, dest);
    } catch (err) {
      if (!process.env.COCALC_TEST_MODE) {
        console.log(err);
      }
      logger.debug("WARNING: error creating a backup", dest, err);
    }
  });

  // a reset's transaction; true if it was rolled back as "trash-pending"
  private runResetTransaction = (fn: () => void): boolean => {
    try {
      this.runTransaction(fn);
      return false;
    } catch (err) {
      if (err instanceof TrashPendingAbort) return true;
      throw err;
    }
  };

  // Every write on the connection runs in a transaction opened here, never as
  // an autocommit (028, V-3): the sets queued before it commit first (arrival
  // order), the stream is armed, and a sync error poisons the file.  Under
  // FULL the COMMIT is durable when it returns.
  private runTransaction = <T>(
    fn: () => T,
    { mutation = true }: { mutation?: boolean } = {},
  ): T => {
    this.drainWriteQueue();
    // 028 B-3a: every mutating transaction costs the owner's budget, checked
    // before it starts and charged only once its COMMIT returned OK
    const budgetOwner = this.budgetOwner();
    const budget = budgetOwner == null ? undefined : ownerBudget(budgetOwner);
    if (budget != null && !budget.fits(chargeFor(0))) {
      throw rateLimitedError(budgetOwner!);
    }
    this.armBeforeWrite();
    this.pendingRows = 0;
    this.pendingBytes = 0;
    try {
      this.db.exec("BEGIN");
      const result = fn();
      const written = this.pendingBytes;
      this.db.exec("COMMIT");
      budget?.commit(chargeFor(written));
      if (mutation) this.markMaintenanceMutation();
      this.afterWrite();
      return result;
    } catch (err) {
      if (isSqliteSyncError(err)) {
        this.poison(err, "transaction");
      } else if (!this.poisoned && this.db.isTransaction) {
        try {
          this.db.exec("ROLLBACK");
        } catch (err2) {
          if (isSqliteSyncError(err2)) this.poison(err2, "rollback");
        }
      }
      throw err;
    }
  };

  private compress = (
    raw: Buffer,
  ): { raw: Buffer; compress: CompressionAlgorithm } => {
    if (
      this.options.compression!.algorithm == CompressionAlgorithm.None ||
      raw.length <= this.options.compression!.threshold
    ) {
      return { raw, compress: CompressionAlgorithm.None };
    }
    if (this.options.compression!.algorithm == CompressionAlgorithm.Zstd) {
      return { raw: compress(raw), compress: CompressionAlgorithm.Zstd };
    }
    throw Error(
      `unknown compression algorithm: ${this.options.compression!.algorithm}`,
    );
  };

  private setInternal = ({
    encoding,
    raw,
    headers,
    key,
    ttl,
    previousSeq,
    msgID,
    checkpoint,
    changes,
  }: {
    encoding: DataEncoding;
    raw: Buffer;
    headers?: JSONValue;
    key?: string;
    ttl?: number;
    previousSeq?: number;
    msgID?: string;
    checkpoint?: CheckpointUpdate;
    changes: ChangefeedOperation[];
  }): {
    time: number;
    seq: number;
    // a resend of a committed message: nothing written, nothing to emit
    duplicate?: true;
  } => {
    if (previousSeq === null) {
      previousSeq = undefined;
    }
    if (key === null) {
      key = undefined;
    }
    if (msgID != null) {
      // committed, so durable (028): answered from it, with no second row or
      // change.  Also after a restart: a client whose ack was lost (e.g., the
      // host stopped right after the COMMIT) sends it again, and the persisted
      // msg id finds it (§5, §7 F1).
      const existing =
        (this.msgIDs?.get(msgID) as
          | { seq: number; time: number }
          | undefined) ?? this.storedMsgID(msgID);
      if (existing != null) {
        // 087: only the SAME write is answered as a duplicate; another body
        // (raw, encoding, headers, key, ttl, checkpoint) under a stored
        // msgID is refused, and nothing is stored or emitted either way
        const stored = this.storedWriteMatches(existing.seq, {
          encoding,
          raw,
          headers,
          key,
          ttl,
          checkpoint,
        });
        if (stored == "mismatch") {
          logMsgIDConflict(this.options?.path, msgID, "stored");
          throw msgIDConflictError();
        }
        return { seq: existing.seq, time: existing.time, duplicate: true };
      }
    }
    this.checkRequiredHeaders(headers);
    if (key !== undefined && previousSeq !== undefined) {
      const { seq = 0 } =
        (this.db
          .prepare("SELECT seq FROM messages WHERE key=?")
          .get(key) as any) ?? {};
      if (seq != previousSeq) {
        throw new ConatError("wrong last sequence", {
          code: "wrong-last-sequence",
        });
      }
    }
    const serializedHeaders = JSON.stringify(headers);
    this.enforceLimits(messageSize({ serializedHeaders, raw, key }), changes);

    if (key !== undefined) {
      const replaced = this.db
        .prepare("DELETE FROM messages WHERE key = ? RETURNING seq, size")
        .all(key) as { seq: number; size: number }[];
      this.countRemoved(replaced);
      this.forgetSeqs(replaced.map(({ seq }) => seq));
    }
    const { time, seq } = this.insertMessage({
      encoding,
      raw,
      serializedHeaders,
      key,
      ttl,
      msgID,
      checkpoint,
    });
    changes.push({
      seq,
      time,
      key,
      encoding,
      raw,
      headers: headers == null ? undefined : (headers as Headers),
      msgID,
    });
    return {
      time,
      seq,
    };
  };

  // Whether the message stored at seq is the same write as op (087).
  // "gone": the row is no longer there (deleted, trimmed, or expired): there
  // is nothing to compare, and the duplicate answer stores and emits nothing.
  // Compared: encoding, raw, headers (as serialized), key, ttl, and a
  // checkpoint the resend carries (its row must still be where this message
  // put it).  A checkpoint the stored message had but the resend lacks can't
  // be told from a later write's.  previousSeq is
  // not stored (a precondition checked at the first commit), so a committed
  // duplicate can't be compared on it; a duplicate in the same batch is.
  private storedWriteMatches = (
    seq: number,
    op: {
      encoding: DataEncoding;
      raw: Buffer;
      headers?: JSONValue;
      key?: string;
      ttl?: number;
      checkpoint?: CheckpointUpdate;
    },
  ): "match" | "mismatch" | "gone" => {
    const row = this.db
      .prepare(
        `SELECT seq, key, time, compress, encoding, raw, headers, ttl, ${EFFECTIVE_SIZE_SQL} AS size FROM messages WHERE seq=?`,
      )
      .get(seq) as any;
    if (row == null) return "gone";
    if (Number(row.size) > maxPersistMessageBytes()) return "mismatch";
    const stored = dbToMessage({ ...row, ttl: undefined }, Number(row.size));
    if (stored == null) return "gone";
    if (Number(row.encoding) !== Number(op.encoding)) return "mismatch";
    if (!Buffer.from(stored.raw).equals(Buffer.from(op.raw))) return "mismatch";
    const headers = op.headers == null ? null : JSON.stringify(op.headers);
    if ((row.headers ?? null) !== (headers ?? null)) return "mismatch";
    if ((row.key ?? null) !== (op.key ?? null)) return "mismatch";
    if ((row.ttl == null ? null : Number(row.ttl)) !== (op.ttl ?? null)) {
      return "mismatch";
    }
    // a checkpoint: the named one must still be at the seq this message
    // gave it (a later checkpoint of that name replaces it, and then a
    // genuine resend is refused too: stated in the 087 item)
    if (op.checkpoint != null) {
      const cp = this.db
        .prepare("SELECT seq FROM stream_checkpoints WHERE name = ?")
        .get(op.checkpoint.name) as { seq?: number } | undefined;
      if (cp == null || Number(cp.seq) !== (op.checkpoint.seq ?? seq)) {
        return "mismatch";
      }
    }
    return "match";
  };

  // The message a msg id was stored with, if it is still in the stream.
  private storedMsgID = (
    msgID: string,
  ): { seq: number; time: number } | undefined => {
    const row = this.db
      .prepare(
        "SELECT m.seq AS seq, m.time AS time FROM message_ids i JOIN messages m ON m.seq = i.seq WHERE i.msg_id = ? LIMIT 1",
      )
      .get(msgID) as { seq: number; time: number } | undefined;
    if (row == null) return undefined;
    return { seq: Number(row.seq), time: Number(row.time) * 1000 };
  };

  // Insert one message, with its msg id and checkpoint, after all checks.
  private insertMessage = ({
    encoding,
    raw,
    serializedHeaders,
    key,
    ttl,
    msgID,
    checkpoint,
  }: {
    encoding: DataEncoding;
    raw: Buffer;
    serializedHeaders?: string;
    key?: string;
    ttl?: number;
    msgID?: string;
    checkpoint?: CheckpointUpdate;
  }): { time: number; seq: number } => {
    this.verifyIdLedger();
    const time = Date.now();
    const compressedRaw = this.compress(raw);
    const row = this.db
      .prepare(
        "INSERT INTO messages(time, compress, encoding, raw, headers, key, size, ttl) VALUES (?, ?, ?, ?, ?, ?, ?, ?)  RETURNING seq",
      )
      .get(
        time / 1000,
        compressedRaw.compress,
        encoding,
        compressedRaw.raw,
        serializedHeaders ?? null,
        key ?? null,
        messageSize({ serializedHeaders, raw, key }),
        ttl ?? null,
      );
    const seq = Number((row as any).seq);
    const size = messageSize({ serializedHeaders, raw, key });
    this.countAdded(seq, size);
    this.pendingRows += 1;
    this.pendingBytes += size;
    this.db
      .prepare("UPDATE history_epochs SET info_json=? WHERE last_seq IS NULL")
      .run(ledgerInfo(seq));
    if (msgID != null) {
      // persisted, so after a reset a client can learn which of its patches
      // the server accepted (historyInclusion)
      this.db
        .prepare("INSERT INTO message_ids(seq, msg_id) VALUES (?, ?)")
        .run(seq, msgID);
    }
    if (checkpoint != null) {
      this.writeCheckpoint({
        name: checkpoint.name,
        seq: checkpoint.seq ?? seq,
        time: checkpoint.time ?? time,
        data: checkpoint.data,
        snapshotSeq: seq,
      });
    }
    return { time, seq };
  };

  // ---------------------------------------------------------------------
  // Writes: group commit (finding 028, DESIGN §3).  Disk streams commit with
  // synchronous=FULL, so a COMMIT that returned OK is durable, and every
  // set/setMany is acked and emitted only after the COMMIT of its batch
  // returned OK.  The requests queued for a stream commit together, in one
  // transaction: each in its own SAVEPOINT (and each op of a setMany in a
  // nested one), so a failing request or op gets its own error and leaves
  // nothing behind.  Everything a request does in memory (its changes, its
  // msgID, the write counter's rows) stays with the batch until the COMMIT
  // returned OK, and is dropped with a rollback.

  // set/setMany from a client: the promise settles once the batch's COMMIT
  // returned (or failed)
  setQueued = (
    operation: WriteOperation,
    order?: WriteOrder,
  ): Promise<{ seq: number; time: number }> =>
    new Promise((resolve, reject) => {
      this.enqueueWrite({ kind: "set", ops: [operation], resolve, reject, order });
    });

  setManyQueued = (
    operations: WriteOperation[],
    order?: WriteOrder,
  ): Promise<SetManyResult> =>
    new Promise((resolve, reject) => {
      this.enqueueWrite({ kind: "setMany", ops: operations, resolve, reject, order });
    });

  // A write of a client that is not a set/setMany (delete, metadata, config,
  // checkpoints, ...), run in its order (AS-B3-ORDER-1).  The queued sets
  // commit first -- the queue holds every earlier set of every connection in
  // arrival order -- so the order check sees their refusals; then the check,
  // then fn (whose own budget check may refuse it).
  runOrdered = <T>(order: WriteOrder | undefined, fn: () => T): T => {
    if (order == null) return fn();
    this.drainWriteQueue();
    const { state, wseq, wfloor } = order;
    const verdict = state.check(wseq, wfloor);
    if (verdict == "stale" || verdict == "overflow") {
      throw writeOrderError(verdict);
    }
    if (verdict == "blocked") {
      if (!state.noteRefused(wseq)) throw writeOrderError("overflow");
      throw rateLimitedError(this.budgetOwner() ?? "host");
    }
    try {
      const result = fn();
      state.noteAdmitted(wseq);
      return result;
    } catch (err) {
      if ((err as any)?.code === "rate_limited") {
        if (!state.noteRefused(wseq)) throw writeOrderError("overflow");
      } else {
        // resolved (failed): the client won't resend it
        state.noteAdmitted(wseq);
      }
      throw err;
    }
  };

  // The same, synchronously: whatever is queued commits first (arrival
  // order), then this, as one batch of its own.
  set = (operation: WriteOperation): { seq: number; time: number } => {
    const request = this.enqueueWrite(
      { kind: "set", ops: [operation] },
      { schedule: false },
    );
    this.drainWriteQueue();
    return this.syncOutcome(request);
  };

  setMany = (operations: WriteOperation[]): SetManyResult => {
    const request = this.enqueueWrite(
      { kind: "setMany", ops: operations },
      { schedule: false },
    );
    this.drainWriteQueue();
    return this.syncOutcome(request);
  };

  private syncOutcome = (request: WriteRequest): any => {
    const outcome = request.outcome;
    if (outcome == null) {
      throw Error("bug: a write was not settled by its flush");
    }
    if ("error" in outcome) throw outcome.error;
    return outcome.value;
  };

  private enqueueWrite = (
    request: Omit<WriteRequest, "bytes">,
    { schedule = true }: { schedule?: boolean } = {},
  ): WriteRequest => {
    const queued: WriteRequest = {
      ...request,
      bytes: request.ops.reduce(
        (total, op) => total + (op.raw?.length ?? 0),
        0,
      ),
    };
    if (this.poisoned || this.closing) {
      this.settle(queued, {
        error: retryableWriteError(this.poisoned ? "poisoned" : "closing"),
      });
      return queued;
    }
    this.writeQueue.push(queued);
    if (schedule) this.scheduleFlush();
    return queued;
  };

  // a flush after the event loop's current I/O phase, so every request that
  // arrived in it joins the batch; W ms later, if configured (the bench)
  private scheduleFlush = (): void => {
    if (this.flushTimer != null) return;
    const flush = () => {
      this.flushTimer = undefined;
      this.flushWriteBatch();
      if (this.writeQueue.length > 0) this.scheduleFlush();
    };
    this.flushTimer =
      writeBatchWindowMs > 0
        ? setTimeout(flush, writeBatchWindowMs)
        : setImmediate(flush);
  };

  private cancelScheduledFlush = (): void => {
    const timer = this.flushTimer;
    if (timer == null) return;
    this.flushTimer = undefined;
    clearTimeout(timer as any);
    clearImmediate(timer as any);
  };

  // Commits everything queued, now, batch by batch.  Every other write calls
  // this first, so commands apply in arrival order.
  drainWriteQueue = (): void => {
    if (this.flushing) return;
    this.cancelScheduledFlush();
    while (this.writeQueue.length > 0) {
      this.flushWriteBatch();
    }
  };

  // Runs fn once nothing is queued and no transaction is in flight: at once,
  // after committing what is queued (synchronously: storage's SQLite calls
  // are synchronous).  The release of a reference and every close go through
  // this, so a close never runs on uncommitted requests (§4.5).
  atWriteIdle = (fn: () => void): void => {
    this.drainWriteQueue();
    fn();
  };

  private takeWriteBatch = (): WriteRequest[] => {
    const batch: WriteRequest[] = [];
    let bytes = 0;
    while (
      this.writeQueue.length > 0 &&
      batch.length < WRITE_BATCH_MAX_REQUESTS
    ) {
      const next = this.writeQueue[0];
      if (batch.length > 0 && bytes + next.bytes > WRITE_BATCH_MAX_BYTES) break;
      batch.push(this.writeQueue.shift()!);
      bytes += next.bytes;
    }
    return batch;
  };

  private settle = (request: WriteRequest, outcome: WriteOutcome): void => {
    if (request.outcome != null) return;
    request.outcome = outcome;
    if ("error" in outcome) {
      request.reject?.(outcome.error);
    } else {
      request.resolve?.(outcome.value);
    }
  };

  private flushWriteBatch = (): void => {
    const batch = this.takeWriteBatch();
    if (batch.length == 0) return;
    if (this.poisoned || this.closing) {
      const error = retryableWriteError(this.poisoned ? "poisoned" : "closing");
      for (const request of batch) this.settle(request, { error });
      return;
    }
    this.flushing = true;
    let changes: ChangefeedOperation[] = [];
    try {
      changes = this.commitWriteBatch(batch);
    } catch (err) {
      // a bug: never leave a request unsettled
      logger.error("persist: write batch failed unexpectedly", {
        path: this.options?.path,
        err: `${err}`,
      });
      for (const request of batch) this.settle(request, { error: err });
    } finally {
      this.flushing = false;
    }
    if (this.poisoned) {
      this.failQueuedWrites("poisoned");
      return;
    }
    // committed (= durable): emitted in arrival order, once the flush is
    // over, so a listener that writes (a sync set) starts a flush of its own
    this.emitChange(...changes);
    if (changes.length > 0) {
      this.throttledBackup();
    }
    this.afterWrite();
  };

  // Commits batch; returns the changes to emit, in arrival order (none if
  // nothing committed).
  private commitWriteBatch = (batch: WriteRequest[]): ChangefeedOperation[] => {
    const failAll = (error: unknown) => {
      for (const request of batch) this.settle(request, { error });
    };
    try {
      this.armBeforeWrite();
    } catch (err) {
      failAll(err);
      return [];
    }
    if (this.walRestarted) {
      // the first batch after a completed checkpoint (a WAL restart)
      this.walRestarted = false;
      faultPhase?.("after-restart", { path: `${this.options?.path}` });
    }
    this.pendingRows = 0;
    this.pendingBytes = 0;
    try {
      this.db.exec("BEGIN");
    } catch (err) {
      this.abortWriteBatch(batch, err);
      return [];
    }

    // the write budget of the stream's owner, and this batch's charges
    const budgetOwner = this.budgetOwner();
    const budget = budgetOwner == null ? undefined : ownerBudget(budgetOwner);
    const pending: Charge = { txn: 0, bytes: 0 };
    let refusedInBatch = false;
    // the requests (and ops) whose msgID is new in this batch, for the
    // duplicates later in it
    const owners = new Map<string, { request: WriteRequest; op: number }>();
    // per request: per op, its result, its error, or the op it duplicates
    const results = new Map<WriteRequest, OpResult[]>();
    const changes = new Map<WriteRequest, ChangefeedOperation[]>();
    const newMsgIDs: { msgID: string; seq: number; time: number }[] = [];
    let wrote = false;
    // set when SQLite rolled back the whole transaction, or a sync error:
    // nothing more is applied (§3, SA H1)
    let abort: { err: unknown; failing?: WriteRequest } | undefined;
    const transactionGone = (err?: unknown) =>
      isSqliteSyncError(err) || !this.db.isTransaction;

    let n = 0;
    for (const request of batch) {
      if (!this.db.isTransaction) {
        abort = { err: lostTransactionError() };
        break;
      }
      // 028 B-3a: the owner's write budget, against what it would have left
      // after this batch's charges so far; nothing is applied if over.  Once
      // one request of this stream is refused, every LATER request of the
      // batch is refused too (SA-B3a-1): a smaller later write that would fit
      // must not commit ahead of the refused one (the client resends both, in
      // order).
      //
      // AS-B3-ORDER-1: a write with its client's order is checked against
      // that connection's state instead, across batches: refused while an
      // earlier write of the connection is still refused; a stale copy of a
      // write the client already resolved is never applied.
      const order = request.order;
      const verdict = order?.state.check(order.wseq, order.wfloor) ?? "ok";
      if (verdict == "stale" || verdict == "overflow") {
        this.settle(request, { error: writeOrderError(verdict) });
        continue;
      }
      const charge = chargeFor(request.bytes);
      if (
        verdict == "blocked" ||
        (budget != null &&
          ((order == null && refusedInBatch) || !budget.fits(charge, pending)))
      ) {
        if (order == null) refusedInBatch = true;
        if (order != null && !order.state.noteRefused(order.wseq)) {
          this.settle(request, { error: writeOrderError("overflow") });
          continue;
        }
        this.settle(request, {
          error: rateLimitedError(budgetOwner ?? "host"),
        });
        continue;
      }
      // past the order and the budget: resolved here, whatever happens next
      // (committed, or failed with its own error; the client won't resend)
      order?.state.noteAdmitted(order.wseq);
      const name = `req_${n++}`;
      try {
        this.db.exec(`SAVEPOINT ${name}`);
      } catch (err) {
        abort = { err, failing: request };
        break;
      }
      const requestResults: OpResult[] = [];
      const requestChanges: ChangefeedOperation[] = [];
      let requestFailed: unknown = undefined;
      for (let i = 0; i < request.ops.length; i++) {
        const op = request.ops[i];
        const owner = op.msgID != null ? owners.get(op.msgID) : undefined;
        if (owner != null) {
          // a duplicate of an op earlier in this batch: it gets that op's
          // result, and writes and emits nothing -- but only if it is the
          // SAME write; another body under that msgID is refused (087)
          const ownerOp = owner.request.ops[owner.op];
          if (!sameWriteOperation(ownerOp, op)) {
            logMsgIDConflict(this.options?.path, op.msgID!, "batch");
            requestResults.push({ error: msgIDConflictError() });
            if (request.kind != "setMany") requestFailed = msgIDConflictError();
            continue;
          }
          requestResults.push({ duplicateOf: owner });
          continue;
        }
        const nested =
          request.kind == "setMany" ? `${name}_op_${i}` : undefined;
        if (nested != null) {
          if (!this.db.isTransaction) {
            abort = { err: lostTransactionError(), failing: request };
            break;
          }
          try {
            this.db.exec(`SAVEPOINT ${nested}`);
          } catch (err) {
            abort = { err, failing: request };
            break;
          }
        }
        const opChanges: ChangefeedOperation[] = [];
        const rows = this.pendingRows;
        const bytes = this.pendingBytes;
        try {
          const result = this.setInternal({ ...op, changes: opChanges });
          if (nested != null) this.db.exec(`RELEASE ${nested}`);
          requestResults.push({
            value: { seq: result.seq, time: result.time },
          });
          requestChanges.push(...opChanges);
          if (!result.duplicate) {
            wrote = true;
            if (op.msgID != null) {
              owners.set(op.msgID, { request, op: i });
              newMsgIDs.push({
                msgID: op.msgID,
                seq: result.seq,
                time: result.time,
              });
            }
          }
        } catch (err) {
          // its rows (and changes, dropped with opChanges) are not committed
          this.pendingRows = rows;
          this.pendingBytes = bytes;
          if (transactionGone(err)) {
            abort = { err, failing: request };
            break;
          }
          if (nested == null) {
            // a set: the request fails as a whole
            requestFailed = err;
            break;
          }
          try {
            this.db.exec(`ROLLBACK TO ${nested}`);
            this.db.exec(`RELEASE ${nested}`);
          } catch (err2) {
            abort = { err: err2, failing: request };
            break;
          }
          if (!this.db.isTransaction) {
            abort = { err: lostTransactionError(), failing: request };
            break;
          }
          requestResults.push({ error: err });
        }
      }
      if (abort != null) break;
      if (requestFailed != null) {
        try {
          this.db.exec(`ROLLBACK TO ${name}`);
          this.db.exec(`RELEASE ${name}`);
        } catch (err2) {
          abort = { err: err2, failing: request };
          break;
        }
        if (!this.db.isTransaction) {
          abort = { err: lostTransactionError(), failing: request };
          break;
        }
        this.settle(request, { error: requestFailed });
        continue;
      }
      try {
        this.db.exec(`RELEASE ${name}`);
      } catch (err) {
        abort = { err, failing: request };
        break;
      }
      results.set(request, requestResults);
      changes.set(request, requestChanges);
      // batch-local until COMMIT returned OK (committed-work accounting)
      pending.txn += charge.txn;
      pending.bytes += charge.bytes;
    }

    if (abort != null) {
      this.abortWriteBatch(batch, abort.err, abort.failing);
      return [];
    }
    if (!this.db.isTransaction) {
      this.abortWriteBatch(batch, lostTransactionError());
      return [];
    }
    if (!wrote) {
      // no request wrote anything: no COMMIT, so no sync (group commit must
      // not add commits)
      try {
        this.db.exec("ROLLBACK");
      } catch (err) {
        if (isSqliteSyncError(err)) {
          this.poison(err, "rollback");
          this.failBatch(batch, retryableWriteError("poisoned"));
          return [];
        }
      }
    } else {
      faultPhase?.("commit", { path: `${this.options?.path}`, requests: batch.length });
      try {
        this.db.exec("COMMIT");
      } catch (err) {
        this.abortWriteBatch(batch, err);
        return [];
      }
      faultPhase?.("acked", { path: `${this.options?.path}`, requests: batch.length });
      this.markMaintenanceMutation();
      for (const { msgID, seq, time } of newMsgIDs) {
        this.msgIDs.set(msgID, { seq, time });
      }
      budget?.commit(pending);
    }

    // committed (= durable): ack, then emit, in arrival order
    const final = (result: OpResult): { value: any } | { error: unknown } => {
      if (!("duplicateOf" in result)) return result;
      // the op it duplicates is earlier in this batch and committed with it
      // (an owner is recorded only once its op was released)
      const owner = results.get(result.duplicateOf.request)?.[
        result.duplicateOf.op
      ];
      if (owner == null || "duplicateOf" in owner) {
        return { error: retryableWriteError("aborted") };
      }
      return owner;
    };
    for (const request of batch) {
      if (request.outcome != null) continue; // a set that failed alone
      const requestResults = (results.get(request) ?? []).map(final);
      if (request.kind == "set") {
        this.settle(
          request,
          requestResults[0] ?? { error: lostTransactionError() },
        );
      } else {
        this.settle(request, {
          value: requestResults.map((result) =>
            "error" in result
              ? { error: `${result.error}`, code: (result.error as any)?.code }
              : result.value,
          ),
        });
      }
    }
    return batch.flatMap((request) => changes.get(request) ?? []);
  };

  private failBatch = (batch: WriteRequest[], error: unknown): void => {
    for (const request of batch) this.settle(request, { error });
  };

  // Nothing of the batch is committed, and nothing of it is acked or emitted.
  // A sync error poisons the file (§3.2.2 A); otherwise SQLite rolled back or
  // the COMMIT failed: the failing request gets its own error, and the class
  // of an out-of-space error goes to every request of the batch, so clients
  // at quota don't retry in a loop (V-2); the others retry.
  private abortWriteBatch = (
    batch: WriteRequest[],
    err: unknown,
    failing?: WriteRequest,
  ): void => {
    this.pendingRows = 0;
    this.pendingBytes = 0;
    if (isSqliteSyncError(err)) {
      this.poison(err, "write batch");
      this.failBatch(batch, retryableWriteError("poisoned"));
      return;
    }
    if (this.db.isTransaction) {
      try {
        this.db.exec("ROLLBACK");
      } catch (err2) {
        if (isSqliteSyncError(err2)) {
          this.poison(err2, "rollback");
          this.failBatch(batch, retryableWriteError("poisoned"));
          return;
        }
      }
    }
    const shared = writeErrorForEveryRequest(err, this.options?.path);
    for (const request of batch) {
      if (shared != null) {
        this.settle(request, { error: shared });
      } else if (
        request === failing ||
        (failing == null && batch.length == 1)
      ) {
        this.settle(request, { error: err });
      } else {
        this.settle(request, { error: retryableWriteError("aborted") });
      }
    }
    logger.debug("persist: write batch aborted", {
      path: this.options?.path,
      requests: batch.length,
      err: `${err}`,
    });
  };

  private failQueuedWrites = (reason: "poisoned" | "closing"): void => {
    this.cancelScheduledFlush();
    const queued = this.writeQueue.splice(0);
    const error = retryableWriteError(reason);
    for (const request of queued) this.settle(request, { error });
  };

  private checkRequiredHeaders = (headers?: JSONValue): void => {
    const required = this.conf.required_headers as
      | Record<string, unknown>
      | null
      | undefined;
    if (required == null || typeof required !== "object") {
      return;
    }
    const provided =
      headers != null && typeof headers === "object"
        ? (headers as Record<string, unknown>)
        : {};
    for (const [key, expected] of Object.entries(required)) {
      if (!Object.is(provided[key], expected)) {
        throw new ConatError(`required header mismatch for '${key}'`, {
          code: "reject",
        });
      }
    }
  };

  get = ({
    seq,
    key,
  }: { seq: number; key: undefined } | { seq: undefined; key: string }):
    | StoredMessage
    | undefined => {
    const ttl = this.conf.allow_msg_ttl ? ", ttl" : "";
    // Check the size before reading the (possibly huge) data.
    let meta: { seq: number; size: number } | undefined;
    if (seq) {
      meta = this.db
        .prepare(
          `SELECT seq, ${EFFECTIVE_SIZE_SQL} AS size FROM messages WHERE seq=?`,
        )
        .get(seq) as any;
    } else if (key != null) {
      // NOTE: we guarantee when doing set above that there is at most one
      // row with a given key.  Also there's a unique constraint.
      meta = this.db
        .prepare(
          `SELECT seq, ${EFFECTIVE_SIZE_SQL} AS size FROM messages WHERE key=?`,
        )
        .get(key) as any;
    }
    if (meta == null) {
      return undefined;
    }
    const sizeLimit = maxPersistMessageBytes();
    if (Number(meta.size) > sizeLimit) {
      throw persistMessageTooLargeError({
        size: Number(meta.size),
        limit: sizeLimit,
        seq: Number(meta.seq),
        epoch: this.currentEpoch(),
      });
    }
    const x = this.db
      .prepare(
        `SELECT seq, key, time, compress, encoding, raw, headers${ttl} FROM messages WHERE seq=?`,
      )
      .get(meta.seq);
    return dbToMessage(x as any, Number(meta.size));
  };

  seqBounds = (): StreamSeqBounds => {
    const row = this.db
      .prepare(
        "SELECT MIN(seq) AS oldest_retained_seq, MAX(seq) AS newest_retained_seq FROM messages",
      )
      .get() as
      | {
          oldest_retained_seq?: number | null;
          newest_retained_seq?: number | null;
        }
      | undefined;
    return {
      oldest_retained_seq:
        row?.oldest_retained_seq == null
          ? undefined
          : Number(row.oldest_retained_seq),
      newest_retained_seq:
        row?.newest_retained_seq == null
          ? undefined
          : Number(row.newest_retained_seq),
    };
  };

  // Plan one page of a replay from message sizes alone (cheap; no message
  // data is read): the messages after after_seq through end_seq, ending once
  // their uncompressed sizes reach maxBytes but always including at least one.
  planPage = ({
    after_seq,
    end_seq,
    maxRows,
    maxBytes,
  }: {
    after_seq: number;
    end_seq?: number;
    maxRows: number;
    maxBytes: number;
  }): { seq: number; size: number }[] => {
    const where = "seq>?" + (end_seq != null ? " AND seq<=?" : "");
    const params = end_seq != null ? [after_seq, end_seq] : [after_seq];
    const sizes = this.db
      .prepare(
        `SELECT seq, ${EFFECTIVE_SIZE_SQL} AS size FROM messages WHERE ${where} ORDER BY seq LIMIT ?`,
      )
      .all(...params, maxRows) as { seq: number; size: number }[];
    const page: { seq: number; size: number }[] = [];
    let bytes = 0;
    for (const row of sizes) {
      const size = Number(row.size);
      bytes += size;
      if (bytes > maxBytes && page.length > 0) {
        break;
      }
      page.push({ seq: Number(row.seq), size });
    }
    return page;
  };

  // Read the messages with after_seq < seq <= last_seq.  A complete query, so
  // a caller can yield between pages without holding a SQLite iterator open.
  readPage = (after_seq: number, last_seq: number): StoredRow[] => {
    return this.db
      .prepare(
        `SELECT seq, key, time, compress, encoding, raw, headers, ${EFFECTIVE_SIZE_SQL} AS size FROM messages WHERE seq>? AND seq<=? ORDER BY seq`,
      )
      .all(after_seq, last_seq) as unknown as StoredRow[];
  };

  *getAll({
    start_seq,
    end_seq,
  }: {
    end_seq?: number;
    start_seq?: number;
  } = {}): IterableIterator<StoredMessage> {
    let query: string, stmt;

    const where: string[] = [];
    const v: number[] = [];
    if (start_seq != null) {
      where.push("seq>=?");
      v.push(start_seq);
    }
    if (end_seq != null) {
      where.push("seq<=?");
      v.push(end_seq);
    }
    // Check sizes before reading any (possibly huge) data.
    const sizeLimit = maxPersistMessageBytes();
    const whereSql = where.length == 0 ? "" : " where " + where.join(" AND ");
    const tooLarge = [...where, `${EFFECTIVE_SIZE_SQL} > ?`].join(" AND ");
    const oversized = this.db
      .prepare(
        `SELECT seq, ${EFFECTIVE_SIZE_SQL} AS size FROM messages WHERE ${tooLarge} ORDER BY seq LIMIT 1`,
      )
      .get(...v, sizeLimit) as { seq: number; size: number } | undefined;
    if (oversized != null) {
      throw persistMessageTooLargeError({
        size: Number(oversized.size),
        limit: sizeLimit,
        seq: Number(oversized.seq),
        epoch: this.currentEpoch(),
      });
    }
    query = `SELECT seq, key, time, compress, encoding, raw, headers, ${EFFECTIVE_SIZE_SQL} AS size FROM messages ${whereSql} ORDER BY seq`;
    stmt = this.db.prepare(query);
    for (const row of stmt.iterate(...v)) {
      yield dbToMessage(row, Number(row.size))!;
    }
  }

  delete = ({
    seq,
    seqs: seqs0,
    last_seq,
    all,
  }: {
    seq?: number;
    seqs?: number[];
    last_seq?: number;
    all?: boolean;
  }): { seqs: number[] } => {
    // SQLite reuses freed pages. Do not run a full VACUUM while this live
    // stream is open; physical compaction must be coordinated offline.
    let seqs: number[] = [];
    if (all) {
      this.runTransaction(() => {
        const rows = this.db
          .prepare("DELETE FROM messages RETURNING seq, size")
          .all() as { seq: number; size: number }[];
        seqs = rows.map((row) => row.seq);
        this.countRemoved(rows);
        this.db.prepare("DELETE FROM stream_checkpoints").run();
        this.forgetSeqs(seqs);
      });
    } else if (last_seq) {
      this.runTransaction(() => {
        const rows = this.db
          .prepare("DELETE FROM messages WHERE seq<=? RETURNING seq, size")
          .all(last_seq) as { seq: number; size: number }[];
        seqs = rows.map((row) => row.seq);
        this.countRemoved(rows);
        this.deleteCheckpointsInSeqs(seqs);
      });
    } else if (seq) {
      this.runTransaction(() => {
        const rows = this.db
          .prepare("DELETE FROM messages WHERE seq=? RETURNING seq, size")
          .all(seq) as { seq: number; size: number }[];
        seqs = rows.map((row) => row.seq);
        this.countRemoved(rows);
        this.deleteCheckpointsInSeqs(seqs);
      });
    } else if (seqs0) {
      const statement = this.db.prepare(
        "DELETE FROM messages WHERE seq=? RETURNING seq, size",
      );
      this.runTransaction(() => {
        for (const s of seqs0) {
          this.countRemoved(
            statement.all(s) as { seq: number; size: number }[],
          );
        }
        this.deleteCheckpointsInSeqs(seqs0);
      });
      seqs = seqs0;
    }
    this.emitChange({ op: "delete", seqs });
    this.throttledBackup();
    return { seqs };
  };

  // Reset the history of a sync document -- TimeTravel's "purge history", and
  // the automatic reset of a history that cannot be loaded -- in one
  // transaction, so concurrent resets and writers cannot interleave:
  //  - check the conditions: ifOversizedSeq, ifInitEpoch, ifRevision, and that
  //    a seed covers every accepted message (coveredSeq); a repeated opId
  //    returns the first result;
  //  - fence: only writes with the new history_epoch header are accepted from
  //    now on, so copies of the document opened before cannot add to the new
  //    history;
  //  - publish the new epoch in the metadata, so those copies close;
  //  - delete the old messages, or archive them as loadable segments (what is
  //    in no loadable segment is removed, and counted), within
  //    maxArchiveBytes;
  //  - insert the seed, with its checkpoint, as the first message of the new
  //    history.
  // A crash leaves either the old history or the new seeded one.  A reset
  // that does not archive also drops the history kept by earlier resets, so
  // purging still means the history is gone.
  resetHistory = ({
    minEpoch = 0,
    settings,
    ifOversizedSeq,
    archive,
    ifRevision,
    ifInitEpoch,
    seed,
    coveredSeq,
    allowRollback,
    opId,
    reason,
  }: ResetHistoryOptions = {}): ResetHistoryResult => {
    if (
      opId != null &&
      (typeof opId !== "string" || opId.length == 0 || opId.length > 200)
    ) {
      throw new ConatError("resetHistory: invalid opId", { code: 400 });
    }
    if (
      coveredSeq != null &&
      !(Number.isSafeInteger(coveredSeq) && coveredSeq >= 0)
    ) {
      throw new ConatError("resetHistory: invalid coveredSeq", { code: 400 });
    }
    if (seed != null && coveredSeq == null) {
      throw new ConatError("resetHistory: a seed requires coveredSeq", {
        code: 400,
      });
    }
    const limits = historyLimits();
    // an earlier reset's trash, removed first in bounded steps of their own
    // (H1c §3.3): every retry of a refused reset makes progress
    for (let i = 0; i < RESET_SYNC_TRASH_STEPS; i++) {
      if (this.trashTotals().items == 0 && this.liveCountExact()) break;
      if (this.runTrashStep()) break;
    }
    let result: ResetHistoryResult | undefined;
    let metadata: JSONValue | undefined;
    let seqs: number[] = [];
    let through: number | undefined;
    let trashPending = false;
    let seedChange = undefined as SetOperation | undefined;
    let epochBefore = 0;
    const aborted = this.runResetTransaction(() => {
      if (opId != null) {
        const done = this.db
          .prepare("SELECT result_json FROM history_ops WHERE op_id=?")
          .get(opId) as { result_json: string } | undefined;
        if (done != null) {
          result = { ...JSON.parse(done.result_json), repeated: true };
          return;
        }
      }
      const fence = isPlainRecord(this.conf.required_headers)
        ? this.conf.required_headers
        : {};
      const current = this.getMetadata();
      const currentRecord = isPlainRecord(current) ? current : {};
      const currentSettings = isPlainRecord(currentRecord.settings)
        ? currentRecord.settings
        : {};
      const currentEpoch = Math.max(epochOf(currentSettings), epochOf(fence));
      epochBefore = currentEpoch;
      const refuse = (refused: ResetHistoryRefusal) => {
        result = {
          reset: false,
          history_epoch: currentEpoch,
          count: 0,
          refused,
        };
      };
      if (ifOversizedSeq != null) {
        const row = this.db
          .prepare(
            `SELECT ${EFFECTIVE_SIZE_SQL} AS size FROM messages WHERE seq=?`,
          )
          .get(ifOversizedSeq) as { size: number } | undefined;
        if (row == null || !(row.size > maxPersistMessageBytes())) {
          refuse("not-oversized");
          return;
        }
      }
      if (ifInitEpoch != null && ifInitEpoch !== currentEpoch) {
        refuse("epoch");
        return;
      }
      const newest = this.seq();
      if (
        ifRevision != null &&
        (ifRevision.seq !== newest || ifRevision.count !== this.liveCount())
      ) {
        refuse("moved");
        return;
      }
      if (
        coveredSeq != null &&
        (coveredSeq > newest || (coveredSeq < newest && !allowRollback))
      ) {
        refuse("moved");
        return;
      }
      let seedRaw: Buffer | undefined;
      let seedHeaders: string | undefined;
      if (seed != null) {
        seedRaw = Buffer.isBuffer(seed.raw)
          ? seed.raw
          : Buffer.from(seed.raw.buffer, seed.raw.byteOffset, seed.raw.length);
        if (seed.headers != null && !isPlainRecord(seed.headers)) {
          refuse("seed-invalid");
          return;
        }
        seedHeaders = JSON.stringify({ ...seed.headers });
        if (
          messageSize({ serializedHeaders: seedHeaders, raw: seedRaw }) >
          limits.maxSnapshotBytes
        ) {
          refuse("seed-too-large");
          return;
        }
        let obj: unknown;
        try {
          obj = decode({ encoding: seed.encoding, data: seedRaw });
        } catch {
          obj = undefined;
        }
        if (!isSnapshotPatch(obj)) {
          refuse("seed-invalid");
          return;
        }
      }

      // H1c §3: what this reset will leave as trash, and whether it may
      const lastSeqNow = this.nextSeq() - 1;
      const countExact = this.liveCountExact();
      const liveCount = this.liveCount();
      const liveBytes = this.liveBytes();
      const prospective = this.prospectiveTrash({
        archive: !!archive,
        lastSeq: lastSeqNow,
        countExact,
        liveCount,
        liveBytes,
        limits,
      });
      const pending = this.trashTotals();
      if (
        resetAdmissionHook != null &&
        !resetAdmissionHook({
          path: this.dbPath ?? "",
          newBytes:
            (seed != null ? Number(seed.raw?.length ?? 0) : 0) +
            RESET_WAL_BOUND_BYTES,
          trash: {
            items: pending.items,
            records: pending.records,
            bytes: pending.bytes,
          },
        })
      ) {
        trashPending = true;
        refuse("trash-pending");
        return;
      }
      if (pending.items > 0) {
        const add = prospective.reduce(
          (a, t) => ({
            records: a.records + Math.max(TRASH_MIN_RECORDS, t.records),
            bytes: a.bytes + Math.max(TRASH_MIN_BYTES, t.bytes),
            unknown: a.unknown + (t.exact ? 0 : 1),
          }),
          { records: 0, bytes: 0, unknown: 0 },
        );
        if (
          pending.unknown > 0 ||
          add.unknown > 0 ||
          pending.items + prospective.length > limits.maxTrashItems ||
          pending.records + add.records > limits.maxTrashRecords ||
          pending.bytes + add.bytes > limits.maxTrashBytes
        ) {
          trashPending = true;
          refuse("trash-pending");
          return;
        }
      }

      // before the new epoch is published: are the closing epoch's ids
      // complete?
      this.verifyIdLedger({ epoch: true });
      const history_epoch = Math.max(minEpoch, currentEpoch) + 1;
      this.db
        .prepare(
          `INSERT INTO config (field, value) VALUES('required_headers', ?) ON CONFLICT(field) DO UPDATE SET value=excluded.value`,
        )
        .run(JSON.stringify({ ...fence, history_epoch }));
      metadata = {
        ...currentRecord,
        settings: { ...currentSettings, ...settings, history_epoch },
      };
      this.db
        .prepare(
          `
          INSERT INTO stream_metadata(id, metadata_json, revision)
          VALUES (1, ?, 1)
          ON CONFLICT(id) DO UPDATE SET
            metadata_json=excluded.metadata_json,
            revision=stream_metadata.revision + 1
        `,
        )
        .run(JSON.stringify(metadata));
      // the delete notification lists seqs only for a small history; every
      // client also gets `through` (H1c §2).  seq is the rowid: this reads at
      // most RESET_DELETE_LIST_MAX + 1 index entries, no message.
      const listMax = resetDeleteListMax();
      seqs = this.db
        .prepare("SELECT seq FROM messages ORDER BY seq LIMIT ?")
        .all(listMax + 1)
        .map((row: any) => row.seq);
      if (seqs.length > listMax) seqs = [];
      through = lastSeqNow;

      // close the current epoch: its messages, and what the seed covers
      const lastSeq = this.nextSeq() - 1;
      const closing = this.db
        .prepare("SELECT id FROM history_epochs WHERE last_seq IS NULL")
        .get() as { id: number };
      this.db
        .prepare(
          "UPDATE history_epochs SET last_seq=?, covered_seq=?, info_json=? WHERE id=?",
        )
        .run(
          lastSeq,
          seed != null ? coveredSeq! : null,
          JSON.stringify({
            reason: typeof reason === "string" ? reason.slice(0, 200) : null,
          }),
          closing.id,
        );

      let archiveTable: string | undefined;
      let archived:
        | {
            segments: number;
            dropped: { records: number; bytes: number };
            droppedArchived: { records: number; bytes: number };
          }
        | undefined;
      if (archive) {
        // Renaming keeps the old messages where they are: nothing is copied,
        // so this is fast and needs no disk space.  New messages continue
        // the old sequence numbers.
        archiveTable = this.unusedArchiveTableName();
        const last = (
          this.db
            .prepare("SELECT seq FROM sqlite_sequence WHERE name='messages'")
            .get() as { seq?: number } | undefined
        )?.seq;
        // the renamed table keeps its indexes (dropping them is O(index
        // pages)); the new table's get the next generation's names (H1c)
        this.db.exec(`ALTER TABLE messages RENAME TO "${archiveTable}"`);
        this.createMessagesTable();
        if (last != null) {
          this.db
            .prepare(
              "INSERT INTO sqlite_sequence(name, seq) VALUES('messages', ?)",
            )
            .run(last);
        }
        this.db
          .prepare("UPDATE history_epochs SET archive=? WHERE id=?")
          .run(archiveTable, closing.id);
        const { segments, dropped, scanned } = this.segmentArchive(
          closing.id,
          archiveTable,
          limits,
        );
        // what segmentArchive did not scan is the archive's unindexed
        // remainder: trash, charged now (H1c §3.1 (e), LIMIT-H1C-IMPL-1,
        // CORR-H1C-1), from the live counts, so nothing is measured
        const remainder = {
          records: Math.max(0, liveCount - scanned.records),
          bytes: Math.max(0, liveBytes - scanned.bytes),
        };
        if (remainder.records > 0 || !countExact) {
          this.addTrash({
            kind: "messages",
            target: archiveTable,
            epoch_id: closing.id,
            records: remainder.records,
            bytes: remainder.bytes,
            exact: countExact,
          });
        }
        if (segments == 0) {
          // nothing kept: the table is the remainder alone (or empty)
          this.releaseArchiveTable(archiveTable);
          archiveTable = undefined;
        }
        const quota = this.enforceArchiveQuota(limits);
        const trimmed = this.trimArchivedHistory(limits);
        archived = {
          segments,
          dropped,
          droppedArchived: {
            records: quota.records + trimmed.records,
            bytes: quota.bytes + trimmed.bytes,
          },
        };
      } else {
        // H1c §3: the live history is moved aside in O(1), unreadable at
        // once (no API reads an unindexed archive table), and removed in
        // bounded steps; its ids are trash by range
        const trashTable = this.unusedArchiveTableName();
        const last = (
          this.db
            .prepare("SELECT seq FROM sqlite_sequence WHERE name='messages'")
            .get() as { seq?: number } | undefined
        )?.seq;
        this.db.exec(`ALTER TABLE messages RENAME TO "${trashTable}"`);
        this.createMessagesTable();
        if (last != null) {
          this.db
            .prepare(
              "INSERT INTO sqlite_sequence(name, seq) VALUES('messages', ?)",
            )
            .run(last);
        }
        for (const t of prospective) {
          if (t.kind === "messages") t.target = trashTable;
        }
        this.dropArchivedHistory(limits, {
          records: 0,
          bytes: 0,
          used: true,
        });
        this.db
          .prepare(
            "UPDATE history_epochs SET dropped_records=?, dropped_bytes=? WHERE id=?",
          )
          .run(liveCount, liveBytes, closing.id);
        // purged: nothing is evidence of absence any more
        this.db.prepare("UPDATE history_epochs SET ids_complete=0").run();
      }
      this.db.prepare("DELETE FROM stream_checkpoints").run();
      this.expireArchivedIds(limits);
      this.pruneEpochRows();
      for (const t of prospective) {
        this.addTrash({ ...t, epoch_id: closing.id });
      }
      // Admission again, on what this reset actually added (the archive's
      // remainder and the tables it released are known only now): the same
      // rule as above, so the first reset is always admitted, and a later one
      // that does not fit rolls back, changing nothing (CORR-H1C-1)
      if (pending.items > 0) {
        const after = this.trashTotals();
        if (
          after.unknown > 0 ||
          after.items > limits.maxTrashItems ||
          after.records > limits.maxTrashRecords ||
          after.bytes > limits.maxTrashBytes
        ) {
          throw new TrashPendingAbort();
        }
      }
      // the new history's counts start now, exact
      this.db
        .prepare(
          "UPDATE stream_counts SET records=0, bytes=0, initialized=1, init_cursor=NULL, init_records=0, init_bytes=0, counted_through_seq=? WHERE id=1",
        )
        .run(lastSeq);

      // the new epoch, starting with its seed
      const { lastInsertRowid: epochId } = this.db
        .prepare(
          "INSERT INTO history_epochs(epoch, first_seq, starts_empty, ids_complete, info_json, time) VALUES (?, ?, ?, 1, ?, ?)",
        )
        .run(
          history_epoch,
          lastSeq + 1,
          seed != null ? 0 : 1,
          ledgerInfo(lastSeq),
          Date.now(),
        );
      let seedSeq: number | undefined;
      if (seed != null) {
        const headers = { ...seed.headers, history_epoch };
        const serializedHeaders = JSON.stringify(headers);
        const inserted = this.insertMessage({
          encoding: seed.encoding,
          raw: seedRaw!,
          serializedHeaders,
          msgID: seed.msgID,
          checkpoint:
            seed.checkpoint != null
              ? { name: seed.checkpoint.name, data: seed.checkpoint.data }
              : undefined,
        });
        seedSeq = inserted.seq;
        this.db
          .prepare(
            "INSERT OR REPLACE INTO history_cuts(seq, snapshot_seq) VALUES (?, ?)",
          )
          .run(seedSeq, seedSeq);
        this.db
          .prepare("UPDATE history_epochs SET seed_seq=? WHERE id=?")
          .run(seedSeq, epochId);
        seedChange = {
          seq: seedSeq,
          time: inserted.time,
          encoding: seed.encoding,
          raw: seedRaw!,
          headers: headers as Headers,
          msgID: seed.msgID,
        };
      }

      result = {
        reset: true,
        history_epoch,
        count: liveCount,
        ...(countExact ? {} : { countExact: false }),
        ...(archiveTable != null ? { archive: archiveTable } : {}),
        ...(seedSeq != null ? { seedSeq, coveredSeq } : {}),
        ...(archived ?? {}),
      };
      if (opId != null) {
        this.db
          .prepare(
            "INSERT INTO history_ops(op_id, result_json, time) VALUES (?, ?, ?)",
          )
          .run(opId, JSON.stringify(result), Date.now());
        this.db
          .prepare(
            `DELETE FROM history_ops WHERE op_id NOT IN (SELECT op_id FROM history_ops ORDER BY time DESC, op_id LIMIT ${MAX_HISTORY_OPS})`,
          )
          .run();
      }
    });
    if (aborted) {
      // rolled back: nothing changed
      trashPending = true;
      seedChange = undefined;
      result = {
        reset: false,
        history_epoch: epochBefore,
        count: 0,
        refused: "trash-pending",
      };
    }
    if (trashPending) {
      // its stream drains in the foreground share (H1c §5)
      registerTrashWork(this, true);
    }
    if (!result!.reset || result!.repeated) {
      return result!;
    }
    registerTrashWork(this);
    this.msgIDs.clear();
    if (seedChange?.msgID != null) {
      this.msgIDs.set(seedChange.msgID, {
        time: seedChange.time,
        seq: seedChange.seq,
      });
    }
    // reload the configuration, so the new fence is enforced
    this.config();
    // metadata first: open copies of the document close on the new epoch
    // rather than react to their history disappearing
    this.emitChange(
      { op: "metadata", metadata },
      { op: "delete", seqs, through },
      { op: "checkpoints", checkpoints: this.getCheckpoints() },
      ...(seedChange != null ? [seedChange] : []),
    );
    this.throttledBackup();
    return result!;
  };

  // Split the archived epoch into segments: maximal stretches that load
  // within an open's budget (bounded history design §3.2, §4.5), each
  // starting at a cut -- a checkpoint, whose snapshot is written with it --
  // or at the empty document if nothing was ever removed from the epoch's
  // start.  Messages in no segment cannot be loaded, so they are removed.
  // Heads and parents are not known here; the loader still verifies a cut.
  //
  // Only the newest stretch that the archive bounds could keep is scanned:
  // at most maxArchiveRecords messages, newest first, by seq and size alone.
  // An epoch from before these bounds can be far larger; what is older than
  // that stretch is left to trimArchivedHistory, which removes it a bounded
  // amount at a time.
  private segmentArchive = (
    epochId: number,
    table: string,
    limits: HistoryLimits,
  ): {
    segments: number;
    dropped: { records: number; bytes: number };
    // the newest stretch scanned (and kept or removed); the rest of the
    // table, older, is left to trimArchivedHistory
    scanned: { records: number; bytes: number };
  } => {
    const epoch = this.db
      .prepare("SELECT starts_empty FROM history_epochs WHERE id=?")
      .get(epochId) as { starts_empty: number };
    let tailStart: number | undefined;
    let tailRecords = 0;
    let tailBytes = 0;
    let charged = ARCHIVE_TABLE_OVERHEAD_BYTES;
    for (const row of this.db
      .prepare(
        `SELECT seq, ${EFFECTIVE_SIZE_SQL} AS size FROM "${table}" ORDER BY seq DESC`,
      )
      .iterate() as Iterable<{ seq: number; size: number }>) {
      charged += Number(row.size) + ARCHIVE_RECORD_OVERHEAD_BYTES;
      if (
        tailRecords + 1 > limits.maxArchiveRecords ||
        charged > limits.maxArchiveBytes
      ) {
        break;
      }
      tailStart = Number(row.seq);
      tailRecords += 1;
      tailBytes += Number(row.size);
    }
    if (tailStart == null) {
      // nothing can be kept: the whole table is left to trimArchivedHistory
      return {
        segments: 0,
        dropped: { records: 0, bytes: 0 },
        scanned: { records: 0, bytes: 0 },
      };
    }
    const { first } = this.db
      .prepare(`SELECT MIN(seq) AS first FROM "${table}"`)
      .get() as { first: number };
    // the empty document is a cut only if the scan starts at the epoch's start
    const startsEmpty = epoch.starts_empty && Number(first) === tailStart;
    // the current snapshot checkpoint is a cut too (e.g., in streams from
    // before history_cuts)
    this.db
      .prepare(
        "INSERT OR IGNORE INTO history_cuts(seq) SELECT seq FROM stream_checkpoints WHERE name=?",
      )
      .run(SNAPSHOT_CHECKPOINT);

    interface Run {
      first: number;
      last: number;
      cut?: number;
      // the snapshot written with the cut; undefined for the empty document,
      // and for a cut whose snapshot is not known (then assume the largest
      // message)
      snap?: number;
      hasSnapshot: boolean;
      seen: boolean;
      snapBytes: number;
      bytes: number;
      records: number;
      maxBytes: number;
    }
    const startRun = (row: {
      seq: number;
      snapshot_seq: number | null;
    }): Run => ({
      first: row.seq,
      last: row.seq,
      cut: row.seq,
      snap: row.snapshot_seq ?? undefined,
      hasSnapshot: true,
      seen: row.snapshot_seq == null,
      snapBytes: 0,
      bytes: 0,
      records: 0,
      maxBytes: 0,
    });
    const add = (run: Run, seq: number, size: number) => {
      if (run.records == 0) run.first = seq;
      run.last = seq;
      run.bytes += size;
      run.records += 1;
      run.maxBytes = Math.max(run.maxBytes, size);
      if (run.snap === seq) {
        run.seen = true;
        run.snapBytes = size;
      }
    };
    const cutBytes = (run: Run) =>
      run.hasSnapshot && run.snap == null ? run.maxBytes : run.snapBytes;
    const fits = (run: Run) =>
      cutBytes(run) <= limits.maxSnapshotBytes &&
      run.bytes - cutBytes(run) <= limits.maxSuffixBytes &&
      run.records - (run.hasSnapshot ? 1 : 0) <= limits.maxOpenRecords;
    const good = (run: Run) => run.records > 0 && run.seen && fits(run);
    const freeze = (run: Run): ArchivedHistorySegment => ({
      first_seq: run.first,
      last_seq: run.last,
      cut_seq: run.cut,
      snapshot_seq: run.snap,
      cut_bytes: cutBytes(run),
      suffix_bytes: run.bytes - cutBytes(run),
      records: run.records,
    });

    // Segments are written as they are found, so memory stays bounded however
    // many there are (enforceArchiveQuota then bounds how many are kept).
    const insert = this.db.prepare(
      "INSERT INTO history_segments(epoch_id, first_seq, last_seq, cut_seq, snapshot_seq, cut_bytes, suffix_bytes, records) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    );
    let segments = 0;
    const kept = { records: 0, bytes: 0 };
    const emit = (s: ArchivedHistorySegment) => {
      insert.run(
        epochId,
        s.first_seq,
        s.last_seq,
        s.cut_seq ?? null,
        s.snapshot_seq ?? null,
        s.cut_bytes,
        s.suffix_bytes,
        s.records,
      );
      segments += 1;
      kept.records += s.records;
      kept.bytes += s.cut_bytes + s.suffix_bytes;
    };
    // the segment being extended
    let cur: Run | null = startsEmpty
      ? {
          first: 0,
          last: 0,
          hasSnapshot: false,
          seen: true,
          snapBytes: 0,
          bytes: 0,
          records: 0,
          maxBytes: 0,
        }
      : null;
    // cur as it was just before the latest cut inside it, if loadable then
    let atCut: ArchivedHistorySegment | null = null;
    // cur as it was at the latest message where it was loadable
    let lastGood: ArchivedHistorySegment | null = null;
    // a segment starting at the latest cut inside cur
    let tail: Run | null = null;
    for (const row of this.db
      .prepare(
        `SELECT m.seq AS seq, ${EFFECTIVE_SIZE_SQL} AS size, c.seq AS cut, c.snapshot_seq AS snapshot_seq FROM "${table}" AS m LEFT JOIN history_cuts AS c ON c.seq = m.seq WHERE m.seq >= ? ORDER BY m.seq`,
      )
      .iterate(tailStart) as Iterable<{
      seq: number;
      size: number;
      cut: number | null;
      snapshot_seq: number | null;
    }>) {
      const seq = Number(row.seq);
      const size = Number(row.size);
      if (row.cut != null) {
        if (cur == null) {
          cur = startRun(row);
          atCut = lastGood = tail = null;
        } else {
          if (cur.records > 0) {
            atCut = good(cur) ? freeze(cur) : null;
          }
          tail = startRun(row);
        }
      }
      if (cur != null) add(cur, seq, size);
      if (tail != null && tail !== cur) add(tail, seq, size);
      while (cur != null && !fits(cur)) {
        if (atCut != null) {
          // end at the latest cut, and continue from it
          emit(atCut);
          cur = tail;
        } else {
          // the loadable start of cur, if any; the rest up to the next cut
          // cannot be loaded
          if (lastGood != null) emit(lastGood);
          cur =
            tail != null && (lastGood == null || tail.first > lastGood.last_seq)
              ? tail
              : null;
        }
        tail = atCut = lastGood = null;
      }
      if (cur != null && good(cur)) {
        lastGood = freeze(cur);
      }
    }
    if (cur != null && good(cur)) {
      emit(freeze(cur));
    } else if (tail != null && good(tail)) {
      emit(freeze(tail));
    }

    // remove the messages of the scanned stretch that are in no segment
    const dropped = {
      records: tailRecords - kept.records,
      bytes: tailBytes - kept.bytes,
    };
    const deleteRange = this.db.prepare(
      `DELETE FROM "${table}" WHERE seq BETWEEN ? AND ?`,
    );
    let from = tailStart;
    for (const s of this.db
      .prepare(
        "SELECT first_seq, last_seq FROM history_segments WHERE epoch_id=? ORDER BY first_seq",
      )
      .iterate(epochId) as Iterable<{ first_seq: number; last_seq: number }>) {
      if (s.first_seq > from) deleteRange.run(from, s.first_seq - 1);
      from = s.last_seq + 1;
    }
    deleteRange.run(from, Number.MAX_SAFE_INTEGER);
    // with no segment, the table is left to trimArchivedHistory
    this.db
      .prepare(
        "UPDATE history_epochs SET archive=?, kept_records=?, kept_bytes=?, dropped_records=?, dropped_bytes=? WHERE id=?",
      )
      .run(
        segments > 0 ? table : null,
        kept.records,
        kept.bytes,
        dropped.records,
        dropped.bytes,
        epochId,
      );
    return {
      segments,
      dropped,
      scanned: { records: tailRecords, bytes: tailBytes },
    };
  };

  // Archived history per stream is bounded in bytes (with a conservative
  // charge for each record's and table's own overhead), records, segments
  // and archives.  Over a bound, the oldest goes first: segment by segment,
  // then whole archives.  Each removal deletes one segment's rows, which are
  // within an open's envelope.  An archive left without segments, with
  // whatever else its table holds, becomes an archive without an index, and
  // trimArchivedHistory removes it a bounded amount at a time.  Only the
  // counts kept in history_epochs are read: nothing is scanned or measured.
  private enforceArchiveQuota = (
    limits: HistoryLimits,
  ): { records: number; bytes: number } => {
    const dropped = { records: 0, bytes: 0 };
    const charge = (records: number, bytes: number) =>
      bytes + ARCHIVE_RECORD_OVERHEAD_BYTES * records;
    const totals = this.db
      .prepare(
        "SELECT COUNT(*) AS tables, SUM(kept_records) AS records, SUM(kept_bytes) AS bytes FROM history_epochs WHERE archive IS NOT NULL",
      )
      .get() as {
      tables: number;
      records: number | null;
      bytes: number | null;
    };
    const usage = {
      tables: Number(totals.tables),
      records: Number(totals.records ?? 0),
      bytes:
        charge(Number(totals.records ?? 0), Number(totals.bytes ?? 0)) +
        ARCHIVE_TABLE_OVERHEAD_BYTES * Number(totals.tables),
      segments: Number(
        (
          this.db
            .prepare("SELECT COUNT(*) AS n FROM history_segments")
            .get() as { n: number }
        ).n,
      ),
    };
    const unregister = (epochId: number) => {
      const { archive } = this.db
        .prepare("SELECT archive FROM history_epochs WHERE id=?")
        .get(epochId) as { archive: string | null };
      this.db
        .prepare("UPDATE history_epochs SET archive=NULL WHERE id=?")
        .run(epochId);
      if (archive != null) this.releaseArchiveTable(archive);
      usage.tables -= 1;
      usage.bytes -= ARCHIVE_TABLE_OVERHEAD_BYTES;
    };
    const oldest = this.db.prepare(
      "SELECT s.epoch_id AS epoch_id, s.first_seq AS first_seq, s.last_seq AS last_seq, s.records AS records, s.cut_bytes + s.suffix_bytes AS bytes, e.archive AS archive FROM history_segments AS s JOIN history_epochs AS e ON e.id = s.epoch_id ORDER BY s.epoch_id, s.first_seq LIMIT 1",
    );
    const dropSegment = (s: {
      epoch_id: number;
      first_seq: number;
      last_seq: number;
      records: number;
      bytes: number;
      archive: string | null;
    }) => {
      const table = archiveTableName(s.archive);
      if (table != null) {
        this.db
          .prepare(`DELETE FROM "${table}" WHERE seq BETWEEN ? AND ?`)
          .run(s.first_seq, s.last_seq);
      }
      this.db
        .prepare(
          "DELETE FROM history_segments WHERE epoch_id=? AND first_seq=?",
        )
        .run(s.epoch_id, s.first_seq);
      this.db
        .prepare(
          "UPDATE history_epochs SET kept_records=kept_records-?, kept_bytes=kept_bytes-?, dropped_records=dropped_records+?, dropped_bytes=dropped_bytes+? WHERE id=?",
        )
        .run(s.records, s.bytes, s.records, s.bytes, s.epoch_id);
      usage.segments -= 1;
      usage.records -= Number(s.records);
      usage.bytes -= charge(Number(s.records), Number(s.bytes));
      dropped.records += Number(s.records);
      dropped.bytes += Number(s.bytes);
    };
    const over = () =>
      usage.bytes > limits.maxArchiveBytes ||
      usage.records > limits.maxArchiveRecords ||
      usage.segments > limits.maxArchiveSegments;
    while (over()) {
      const s = oldest.get() as Parameters<typeof dropSegment>[0] | undefined;
      if (s == null) break;
      dropSegment(s);
      if (
        this.db
          .prepare("SELECT 1 FROM history_segments WHERE epoch_id=? LIMIT 1")
          .get(s.epoch_id) == null
      ) {
        unregister(s.epoch_id);
      }
    }
    // and at most MAX_ARCHIVED_EPOCHS archives, however small
    for (const e of this.db
      .prepare(
        "SELECT id FROM history_epochs WHERE archive IS NOT NULL ORDER BY id LIMIT ?",
      )
      .all(Math.max(0, usage.tables - MAX_ARCHIVED_EPOCHS)) as {
      id: number;
    }[]) {
      for (const s of this.db
        .prepare(
          "SELECT s.epoch_id AS epoch_id, s.first_seq AS first_seq, s.last_seq AS last_seq, s.records AS records, s.cut_bytes + s.suffix_bytes AS bytes, e.archive AS archive FROM history_segments AS s JOIN history_epochs AS e ON e.id = s.epoch_id WHERE s.epoch_id=? ORDER BY s.first_seq",
        )
        .all(e.id) as Parameters<typeof dropSegment>[0][]) {
        dropSegment(s);
      }
      unregister(e.id);
    }
    return dropped;
  };

  // Remove archived history that has no index a bounded amount at a time:
  // archives from before segments, archives whose segments were all removed,
  // and the part of an archive older than its segments (an epoch larger than
  // the archive bounds).  Each call deletes at most maxTrimRecords messages
  // and maxTrimBytes (and at least one message, of at most the largest
  // message size), oldest first, and drops a table once it is empty.  Runs
  // when a stream opens, after each reset, and on purge, so a stream from
  // before the archive bounds reaches them in bounded steps.
  private trimArchivedHistory = (
    limits: HistoryLimits,
    // the step's one budget (H1c §5); by default a budget of its own
    budget: TrimBudget = newTrimBudget(limits),
  ): { records: number; bytes: number; done: boolean } => {
    const trimmed = { records: 0, bytes: 0 };
    // delete the oldest rows below `below`; true if none are left
    const trim = (table: string, below: number): boolean => {
      while (budgetLeft(budget)) {
        const page = this.db
          .prepare(
            `SELECT seq, ${EFFECTIVE_SIZE_SQL} AS size FROM "${table}" WHERE seq < ? ORDER BY seq LIMIT ?`,
          )
          .all(below, Math.max(1, Math.min(budget.records, 1000))) as {
          seq: number;
          size: number;
        }[];
        if (page.length == 0) return true;
        let last: number | undefined;
        for (const row of page) {
          const size = Number(row.size);
          if (!takeRow(budget, size)) break;
          last = Number(row.seq);
          trimmed.records += 1;
          trimmed.bytes += size;
        }
        if (last == null) break;
        this.db
          .prepare(`DELETE FROM "${table}" WHERE seq <= ? AND seq < ?`)
          .run(last, below);
      }
      return (
        this.db
          .prepare(`SELECT 1 FROM "${table}" WHERE seq < ? LIMIT 1`)
          .get(below) == null
      );
    };
    // the older part of each indexed archive (at most MAX_ARCHIVED_EPOCHS)
    for (const e of this.db
      .prepare(
        "SELECT e.archive AS archive, (SELECT MIN(first_seq) FROM history_segments AS s WHERE s.epoch_id = e.id) AS lo FROM history_epochs AS e WHERE e.archive IS NOT NULL ORDER BY e.id",
      )
      .all() as { archive: string; lo: number | null }[]) {
      const table = archiveTableName(e.archive);
      if (table == null || e.lo == null) continue;
      if (!trim(table, e.lo)) return { ...trimmed, done: false };
    }
    // archives without an index, oldest first, a few names at a time
    const unindexed = this.db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'messages_archived_%' AND name NOT IN (SELECT archive FROM history_epochs WHERE archive IS NOT NULL) ORDER BY name LIMIT 8",
    );
    while (budgetLeft(budget)) {
      const names = (unindexed.all() as { name: string }[])
        .map(({ name }) => archiveTableName(name))
        .filter((name): name is string => name != null);
      if (names.length == 0) return { ...trimmed, done: true };
      for (const name of names) {
        if (!trim(name, Number.MAX_SAFE_INTEGER)) {
          return { ...trimmed, done: false };
        }
        this.db.exec(`DROP TABLE "${name}"`);
      }
    }
    return { ...trimmed, done: false };
  };

  // An archive table no epoch refers to any more (its segments, if any, are
  // already deleted) is trash (H1c §3.1 (e), LIMIT-H1C-IMPL-1): covered by
  // its own item if it has one (its unindexed remainder, charged when it was
  // archived); else dropped now if empty (O(1)); else -- a table from before
  // H1c -- an item of unknown size.
  private releaseArchiveTable = (name: string): void => {
    const table = archiveTableName(name);
    if (table == null) return;
    if (
      this.db
        .prepare(
          "SELECT 1 FROM history_trash WHERE kind='messages' AND target=? LIMIT 1",
        )
        .get(table) != null
    ) {
      return;
    }
    if (
      this.db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
        .get(table) == null
    ) {
      return;
    }
    if (this.db.prepare(`SELECT 1 FROM "${table}" LIMIT 1`).get() == null) {
      this.db.exec(`DROP TABLE "${table}"`);
      return;
    }
    this.addTrash({
      kind: "messages",
      target: table,
      records: 0,
      bytes: 0,
      exact: false,
    });
  };

  // Drop all archived history: the segments of indexed archives (each
  // within an open's envelope, at most maxArchiveSegments), then a bounded
  // amount of archived history without an index (trimArchivedHistory); done
  // is false if some of that is left for later calls.  The epochs' msg ids
  // are kept: they are still evidence of what was accepted.
  private dropArchivedHistory = (
    limits: HistoryLimits,
    // the trim's budget; a purge passes none, so its transaction deletes no
    // archived row beyond the segments (H1c §3)
    budget: TrimBudget = newTrimBudget(limits),
  ): { records: number; bytes: number; done: boolean } => {
    const { records, bytes } = this.db
      .prepare(
        "SELECT SUM(kept_records) AS records, SUM(kept_bytes) AS bytes FROM history_epochs WHERE archive IS NOT NULL",
      )
      .get() as { records: number | null; bytes: number | null };
    for (const s of this.db
      .prepare(
        "SELECT s.first_seq AS first_seq, s.last_seq AS last_seq, e.archive AS archive FROM history_segments AS s JOIN history_epochs AS e ON e.id = s.epoch_id",
      )
      .all() as { first_seq: number; last_seq: number; archive: string }[]) {
      const table = archiveTableName(s.archive);
      if (table == null) continue;
      this.db
        .prepare(`DELETE FROM "${table}" WHERE seq BETWEEN ? AND ?`)
        .run(s.first_seq, s.last_seq);
    }
    this.db.prepare("DELETE FROM history_segments").run();
    const released = (
      this.db
        .prepare("SELECT archive FROM history_epochs WHERE archive IS NOT NULL")
        .all() as { archive: string }[]
    ).map(({ archive }) => archive);
    this.db
      .prepare(
        "UPDATE history_epochs SET archive=NULL, dropped_records=dropped_records+kept_records, dropped_bytes=dropped_bytes+kept_bytes, kept_records=0, kept_bytes=0 WHERE archive IS NOT NULL",
      )
      .run();
    for (const table of released) this.releaseArchiveTable(table);
    const trimmed = this.trimArchivedHistory(limits, budget);
    return {
      records: Number(records ?? 0) + trimmed.records,
      bytes: Number(bytes ?? 0) + trimmed.bytes,
      done: trimmed.done,
    };
  };

  // Keep the msg ids of only the newest maxArchivedIdEpochs archived epochs.
  private expireArchivedIds = (limits: HistoryLimits): void => {
    const old = this.db
      .prepare(
        "SELECT id, first_seq, last_seq FROM history_epochs WHERE last_seq IS NOT NULL ORDER BY id DESC LIMIT -1 OFFSET ?",
      )
      .all(limits.maxArchivedIdEpochs) as {
      id: number;
      first_seq: number;
      last_seq: number;
    }[];
    // their ids are removed as trash, by range (prospectiveTrash)
    for (const { id } of old) {
      this.db
        .prepare("UPDATE history_epochs SET ids_complete=0 WHERE id=?")
        .run(id);
    }
  };

  // at most MAX_HISTORY_EPOCH_ROWS closed epochs without an archive
  private pruneEpochRows = (): void => {
    const old = this.db
      .prepare(
        "SELECT id, first_seq, last_seq FROM history_epochs WHERE last_seq IS NOT NULL AND archive IS NULL ORDER BY id DESC LIMIT -1 OFFSET ?",
      )
      .all(MAX_HISTORY_EPOCH_ROWS) as {
      id: number;
      first_seq: number;
      last_seq: number;
    }[];
    // their ids are removed as trash, by range (prospectiveTrash)
    for (const { id } of old) {
      this.db.prepare("DELETE FROM history_segments WHERE epoch_id=?").run(id);
      this.db.prepare("DELETE FROM history_epochs WHERE id=?").run(id);
    }
  };

  // What a reset will leave as trash (H1c §3.1, §4), each charged from stored
  // counts or a bounded count (at most maxTrashRecords + 1 rows read; more
  // is "unknown", charged as the cap):
  //  - a purge: the live messages table (renamed), and every msg id;
  //  - an archive: the msg ids of the epochs that expire with this one;
  //  - both: the cuts of the closing epoch.
  private prospectiveTrash = ({
    archive,
    lastSeq,
    countExact,
    liveCount,
    liveBytes,
    limits,
  }: {
    archive: boolean;
    lastSeq: number;
    countExact: boolean;
    liveCount: number;
    liveBytes: number;
    limits: HistoryLimits;
  }): {
    kind: "messages" | "ids" | "cuts";
    target?: string;
    lo?: number;
    hi?: number;
    records: number;
    bytes: number;
    exact: boolean;
  }[] => {
    const items: ReturnType<typeof this.prospectiveTrash> = [];
    if (!archive) {
      items.push({
        kind: "messages",
        records: countExact ? liveCount : limits.maxTrashRecords,
        bytes: countExact ? liveBytes : limits.maxTrashBytes,
        exact: countExact,
      });
    }
    const probe = (
      table: "message_ids" | "history_cuts",
      lo: number,
      hi: number,
    ) =>
      Number(
        (
          this.db
            .prepare(
              `SELECT COUNT(*) AS n FROM (SELECT 1 FROM ${table} WHERE seq >= ? AND seq <= ? LIMIT ?)`,
            )
            .get(lo, hi, limits.maxTrashRecords + 1) as { n: number }
        ).n,
      );
    const range = (
      kind: "ids" | "cuts",
      table: "message_ids" | "history_cuts",
      lo: number,
      hi: number,
    ) => {
      if (hi < lo) return;
      const n = probe(table, lo, hi);
      if (n == 0) return;
      const exact = n <= limits.maxTrashRecords;
      items.push({
        kind,
        lo,
        hi,
        records: exact ? n : limits.maxTrashRecords,
        bytes: (exact ? n : limits.maxTrashRecords) * TRASH_ID_ROW_BYTES,
        exact,
      });
    };
    if (!archive) {
      range("ids", "message_ids", 0, lastSeq);
    } else {
      // after this reset the closing epoch is the newest closed one; the
      // closed epochs past the newest maxArchivedIdEpochs expire, and with
      // them the rows past MAX_HISTORY_EPOCH_ROWS: the oldest, a prefix of
      // the seq space
      const keep = Math.max(0, limits.maxArchivedIdEpochs - 1);
      const expiring = this.db
        .prepare(
          "SELECT MIN(first_seq) AS lo, MAX(last_seq) AS hi FROM (SELECT first_seq, last_seq FROM history_epochs WHERE last_seq IS NOT NULL ORDER BY id DESC LIMIT -1 OFFSET ?)",
        )
        .get(keep) as { lo: number | null; hi: number | null };
      if (limits.maxArchivedIdEpochs == 0) {
        const open = this.db
          .prepare(
            "SELECT first_seq FROM history_epochs WHERE last_seq IS NULL",
          )
          .get() as { first_seq: number } | undefined;
        range(
          "ids",
          "message_ids",
          Math.min(
            Number(expiring.lo ?? open?.first_seq ?? 0),
            Number(open?.first_seq ?? 0),
          ),
          lastSeq,
        );
      } else if (expiring.lo != null && expiring.hi != null) {
        range("ids", "message_ids", Number(expiring.lo), Number(expiring.hi));
      }
      const pruned = this.db
        .prepare(
          "SELECT MIN(first_seq) AS lo, MAX(last_seq) AS hi FROM (SELECT first_seq, last_seq FROM history_epochs WHERE last_seq IS NOT NULL AND archive IS NULL ORDER BY id DESC LIMIT -1 OFFSET ?)",
        )
        .get(Math.max(0, MAX_HISTORY_EPOCH_ROWS - 1)) as {
        lo: number | null;
        hi: number | null;
      };
      if (
        pruned.lo != null &&
        pruned.hi != null &&
        (expiring.lo == null ||
          Number(pruned.lo) < Number(expiring.lo) ||
          Number(pruned.hi) > Number(expiring.hi))
      ) {
        range("ids", "message_ids", Number(pruned.lo), Number(pruned.hi));
      }
    }
    range("cuts", "history_cuts", 0, lastSeq);
    return items;
  };

  // Which of these msg ids did the server accept, and are they in the current
  // history (see InclusionStatus)?  epoch: the history epoch the ids were
  // written in.  After a reset, an open copy of the document asks this about
  // its pending patches, so it re-applies only those proven absent.
  historyInclusion = ({
    epoch,
    ids,
  }: {
    epoch: number;
    ids: string[];
  }): HistoryInclusion => {
    const limits = historyLimits();
    if (
      typeof epoch !== "number" ||
      !Array.isArray(ids) ||
      ids.length > limits.maxInclusionIds ||
      ids.some((id) => typeof id !== "string" || id.length > 256)
    ) {
      throw new ConatError(
        `historyInclusion: at most ${limits.maxInclusionIds} string ids`,
        { code: 400 },
      );
    }
    const rows = this.db
      .prepare(
        "SELECT epoch, first_seq, last_seq, covered_seq, seed_seq, ids_complete FROM history_epochs ORDER BY id",
      )
      .all() as {
      epoch: number;
      first_seq: number;
      last_seq: number | null;
      covered_seq: number | null;
      seed_seq: number | null;
      ids_complete: number;
    }[];
    // Absence is only proven for a closed epoch: the fence refuses its
    // writes, so nothing more can be accepted in it.
    const asked = rows.filter((row) => row.epoch === epoch);
    const absent =
      asked.length > 0 &&
      asked.every((row) => row.last_seq != null && row.ids_complete === 1);
    // What a msg id accepted at a seq in each range means, as at most two
    // ranges per epoch.  An id can be accepted more than once (a retry after
    // its dedup expired), so it is looked up per range, best evidence first,
    // and each lookup reads at most one index entry: it never collects the
    // id's occurrences.
    const ranges: { lo: number; hi: number; status: InclusionStatus }[] = [];
    rows.forEach((row, i) => {
      if (row.last_seq == null) {
        ranges.push({
          lo: row.first_seq,
          hi: Number.MAX_SAFE_INTEGER,
          status: "live",
        });
        return;
      }
      // each later reset's seed must carry this epoch's seed forward
      const carried = rows
        .slice(i + 1)
        .every(
          (later) =>
            later.last_seq == null ||
            (later.seed_seq != null &&
              later.covered_seq != null &&
              later.covered_seq >= later.seed_seq),
        );
      const covered =
        row.covered_seq != null && carried
          ? Math.min(row.covered_seq, row.last_seq)
          : row.first_seq - 1;
      if (covered >= row.first_seq) {
        ranges.push({ lo: row.first_seq, hi: covered, status: "included" });
      }
      if (row.last_seq > covered) {
        ranges.push({
          lo: Math.max(row.first_seq, covered + 1),
          hi: row.last_seq,
          status: "excluded",
        });
      }
    });
    const rank: InclusionStatus[] = ["included", "live", "excluded"];
    ranges.sort((a, b) => rank.indexOf(a.status) - rank.indexOf(b.status));
    // (msg_id, seq) is the index's key, so this is one seek
    const inRange = this.db.prepare(
      "SELECT seq FROM message_ids WHERE msg_id=? AND seq BETWEEN ? AND ? ORDER BY seq LIMIT 1",
    );
    const anywhere = this.db.prepare(
      "SELECT seq FROM message_ids WHERE msg_id=? LIMIT 1",
    );
    const result: HistoryInclusion["ids"] = {};
    for (const id of ids) {
      if (result[id] != null) continue;
      for (const { lo, hi, status } of ranges) {
        const row = inRange.get(id, lo, hi) as { seq: number } | undefined;
        if (row != null) {
          result[id] = { status, seq: Number(row.seq) };
          break;
        }
      }
      if (result[id] != null) continue;
      if (anywhere.get(id) != null) {
        // accepted at a seq no epoch row describes any more
        result[id] = { status: "unknown" };
      } else {
        result[id] = { status: absent ? "absent" : "unknown" };
      }
    }
    return { history_epoch: this.currentEpoch(), ids: result };
  };

  // The archived epochs and their loadable segments, oldest first.
  historyArchives = (): ArchivedHistoryEpoch[] => {
    // at most maxArchiveSegments are kept (enforceArchiveQuota); the limit
    // also bounds this response if a database holds more
    const segments = new Map<number, ArchivedHistorySegment[]>();
    for (const s of this.db
      .prepare(
        "SELECT epoch_id, first_seq, last_seq, cut_seq, snapshot_seq, cut_bytes, suffix_bytes, records FROM history_segments ORDER BY epoch_id, first_seq LIMIT ?",
      )
      .iterate(historyLimits().maxArchiveSegments) as Iterable<any>) {
      const list = segments.get(s.epoch_id) ?? [];
      list.push({
        first_seq: s.first_seq,
        last_seq: s.last_seq,
        ...(s.cut_seq != null ? { cut_seq: s.cut_seq } : {}),
        ...(s.snapshot_seq != null ? { snapshot_seq: s.snapshot_seq } : {}),
        cut_bytes: s.cut_bytes,
        suffix_bytes: s.suffix_bytes,
        records: s.records,
      });
      segments.set(s.epoch_id, list);
    }
    return (
      this.db
        .prepare(
          "SELECT * FROM history_epochs WHERE last_seq IS NOT NULL ORDER BY id",
        )
        .all() as any[]
    ).map((row) => ({
      epoch: row.epoch,
      first_seq: row.first_seq,
      last_seq: row.last_seq,
      ...(row.covered_seq != null ? { covered_seq: row.covered_seq } : {}),
      ...(row.archive != null ? { archive: row.archive } : {}),
      kept: { records: row.kept_records, bytes: row.kept_bytes },
      dropped: { records: row.dropped_records, bytes: row.dropped_bytes },
      ...(row.info_json != null ? { info: JSON.parse(row.info_json) } : {}),
      time: row.time,
      segments: segments.get(row.id) ?? [],
    }));
  };

  // "Delete archived history to save space": irreversible.  The current
  // history is not touched.  done is false if archived history from before
  // the archive bounds is still being removed, a bounded amount per call.
  purgeArchivedHistory = (): {
    records: number;
    bytes: number;
    done: boolean;
  } => {
    const dropped = this.runTransaction(() =>
      this.dropArchivedHistory(historyLimits()),
    );
    // the tables it released are removed in bounded steps (H1c §5)
    registerTrashWork(this);
    this.throttledBackup();
    return dropped;
  };

  private archivedMessageTables = (): string[] => {
    return (
      (
        this.db
          .prepare("SELECT name FROM sqlite_master WHERE type='table'")
          .all() as { name: string }[]
      )
        .map(({ name }) => name)
        // the name is pasted into SQL (ALTER/DROP TABLE), so only exactly the
        // names this server creates
        .filter((name) => ARCHIVED_MESSAGES_TABLE.test(name))
    );
  };

  private unusedArchiveTableName = (): string => {
    const existing = new Set(this.archivedMessageTables());
    const base = `${ARCHIVED_MESSAGES_PREFIX}${Date.now()}`;
    let name = base;
    for (let i = 1; existing.has(name); i++) {
      name = `${base}_${i}`;
    }
    return name;
  };

  get length(): number {
    const { length } = this.db
      .prepare("SELECT COUNT(*) AS length FROM messages")
      .get() as { length: number };
    return length;
  }

  totalSize = (): number => {
    return (
      (this.db.prepare(`SELECT SUM(size) AS sum FROM messages`).get() as any)
        .sum ?? 0
    );
  };

  seq = (): number => {
    return (
      (this.db.prepare(`SELECT MAX(seq) AS seq FROM messages`).get() as any)
        .seq ?? 0
    );
  };

  // From the stored counts (H1c §1): O(1).  While a stream from before H1c is
  // still being counted, count is exactly COUNT_PROBE_RECORDS + 1 and bytes is
  // what is counted so far.
  inventory = (): PartialInventory => {
    return {
      bytes: this.liveBytes(),
      count: this.liveCount(),
      limits: this.getConfig(),
      seq: this.seq(),
    };
  };

  keys = (): string[] => {
    const v = this.db
      .prepare("SELECT key FROM messages WHERE key IS NOT NULL")
      .all() as {
      key: string;
    }[];
    return v.map(({ key }) => key);
  };

  sqlite = (statement: string, params: any[] = []): any[] => {
    // Matches "attach database" (case-insensitive, ignores whitespace)
    if (/\battach\s+database\b/i.test(statement)) {
      throw Error("ATTACH DATABASE not allowed");
    }
    const stmt = this.db.prepare(statement);
    try {
      return stmt.all(...params);
    } catch (err) {
      if (err.message.includes("run() instead")) {
        stmt.run(...params);
        return [];
      } else {
        throw err;
      }
    }
  };

  // only returns fields that are not set to their default value,
  // and doesn't enforce any limits
  getConfig = (): Partial<Configuration> => {
    const cur: any = {};
    for (const { field, value } of this.db
      .prepare("SELECT * FROM config")
      .all() as any) {
      const { def, fromDb } = CONFIGURATION[field];
      cur[field] = fromDb(value);
      if (cur[field] == def) {
        delete cur[field];
      }
    }
    return cur;
  };

  config = (config?: Partial<Configuration>): Configuration => {
    const next = this.readConfig(config);
    const changes: ChangefeedOperation[] = [];
    if (next.writes.length > 0 || limitsCanDelete(next.full)) {
      // the config writes and the limit deletes: ONE commit (028), and the
      // deletes' changes are emitted after it.  this.conf is the new config
      // inside the transaction (enforceLimits reads it), and the committed
      // one again if it rolls back.
      const committed = this.conf;
      try {
        this.runTransaction(() => this.applyConfig(next, changes), {
          mutation: config != null,
        });
      } catch (err) {
        this.conf = committed;
        throw err;
      }
    } else {
      this.conf = next.full;
    }
    this.emitChange(...changes);
    this.throttledBackup();
    return next.full;
  };

  // The configuration from the file with config's changes; writes nothing.
  private readConfig = (
    config?: Partial<Configuration>,
  ): { full: Configuration; writes: [string, any][] } => {
    const cur: any = {};
    for (const { field, value } of this.db
      .prepare("SELECT * FROM config")
      .all() as any) {
      cur[field] = value;
    }
    const full: Partial<Configuration> = {};
    const writes: [string, any][] = [];
    for (const key in CONFIGURATION) {
      const { def, fromDb, toDb } = CONFIGURATION[key];
      full[key] =
        config?.[key] ?? (cur[key] !== undefined ? fromDb(cur[key]) : def);
      let x = toDb(full[key]);
      if (config?.[key] != null && full[key] != (cur[key] ?? def)) {
        // making a change
        writes.push([key, x]);
      }
      full[key] = fromDb(x);
      if (
        this.options.ephemeral &&
        key == "max_bytes" &&
        (full[key] == null || full[key] <= 0 || full[key] > EPHEMERAL_MAX_BYTES)
      ) {
        // for ephemeral we always make it so max_bytes is capped
        // (note -- this isn't explicitly set in the sqlite database, since we might
        // change it, and by not setting it in the database we can)
        full[key] = EPHEMERAL_MAX_BYTES;
      }
    }
    return { full: full as Configuration, writes };
  };

  // in a transaction: write the changes, then enforce the (new) limits
  private applyConfig = (
    { full, writes }: { full: Configuration; writes: [string, any][] },
    changes: ChangefeedOperation[],
  ): void => {
    for (const [key, x] of writes) {
      this.db
        .prepare(
          `INSERT INTO config (field, value) VALUES(?, ?) ON CONFLICT(field) DO UPDATE SET value=excluded.value`,
        )
        .run(key, x);
    }
    this.conf = full;
    // ensure any new limits are enforced
    this.enforceLimits(0, changes);
  };

  getMetadata = (): JSONValue | undefined => {
    const row = this.db
      .prepare(
        "SELECT metadata_json FROM stream_metadata WHERE id = 1 AND metadata_json IS NOT NULL",
      )
      .get() as { metadata_json?: string } | undefined;
    if (row?.metadata_json == null) {
      return undefined;
    }
    return JSON.parse(row.metadata_json);
  };

  setMetadata = (metadata?: JSONValue): JSONValue | undefined => {
    this.runTransaction(() => {
      if (metadata === undefined) {
        this.db.prepare("DELETE FROM stream_metadata WHERE id = 1").run();
      } else {
        this.db
          .prepare(
            `
            INSERT INTO stream_metadata(id, metadata_json, revision)
            VALUES (1, ?, 1)
            ON CONFLICT(id) DO UPDATE SET
              metadata_json=excluded.metadata_json,
              revision=stream_metadata.revision + 1
          `,
          )
          .run(JSON.stringify(metadata));
      }
    });
    this.emitChange({ op: "metadata", metadata });
    this.throttledBackup();
    return metadata;
  };

  patchMetadata = (delta: JSONValue): JSONValue | undefined => {
    const current = this.getMetadata();
    let next: JSONValue;
    if (isPlainRecord(current) && isPlainRecord(delta)) {
      next = { ...current, ...delta };
    } else {
      next = delta;
    }
    return this.setMetadata(next);
  };

  getCheckpoints = (): StreamCheckpoints => {
    const checkpoints: StreamCheckpoints = {};
    for (const row of this.db
      .prepare(
        "SELECT name, seq, time, data_json FROM stream_checkpoints ORDER BY name",
      )
      .iterate() as Iterable<{
      name: string;
      seq: number;
      time: number;
      data_json?: string | null;
    }>) {
      checkpoints[row.name] = {
        seq: row.seq,
        time: row.time,
        data:
          row.data_json == null || row.data_json === ""
            ? undefined
            : JSON.parse(row.data_json),
      };
    }
    return checkpoints;
  };

  getCheckpoint = (name: string): StreamCheckpoint | undefined => {
    const row = this.db
      .prepare(
        "SELECT seq, time, data_json FROM stream_checkpoints WHERE name = ?",
      )
      .get(name) as
      | { seq: number; time: number; data_json?: string | null }
      | undefined;
    if (row == null) {
      return undefined;
    }
    return {
      seq: row.seq,
      time: row.time,
      data:
        row.data_json == null || row.data_json === ""
          ? undefined
          : JSON.parse(row.data_json),
    };
  };

  setCheckpoint = ({
    name,
    seq,
    time,
    data,
  }: CheckpointUpdate): StreamCheckpoint => {
    if (seq == null) {
      throw Error("setCheckpoint requires seq");
    }
    if (time == null) {
      time = Date.now();
    }
    this.runTransaction(() => {
      this.writeCheckpoint({ name, seq, time, data });
    });
    this.emitChange({
      op: "checkpoints",
      checkpoints: this.getCheckpoints(),
    });
    this.throttledBackup();
    return { seq, time, data };
  };

  deleteCheckpoint = (name: string): void => {
    this.runTransaction(() => {
      this.db
        .prepare("DELETE FROM stream_checkpoints WHERE name = ?")
        .run(name);
    });
    this.emitChange({
      op: "checkpoints",
      checkpoints: this.getCheckpoints(),
    });
    this.throttledBackup();
  };

  private writeCheckpoint = ({
    name,
    seq,
    time,
    data,
    snapshotSeq,
  }: {
    name: string;
    seq: number;
    time: number;
    data?: JSONValue;
    // the message written with this checkpoint, e.g., the snapshot of the
    // patch at seq
    snapshotSeq?: number;
  }): void => {
    this.db
      .prepare(
        `
        INSERT INTO stream_checkpoints(name, seq, time, data_json, revision)
        VALUES (?, ?, ?, ?, 1)
        ON CONFLICT(name) DO UPDATE SET
          seq=excluded.seq,
          time=excluded.time,
          data_json=excluded.data_json,
          revision=stream_checkpoints.revision + 1
      `,
      )
      .run(name, seq, time, data === undefined ? null : JSON.stringify(data));
    // A snapshot checkpoint is a place a load can start from, so the archive
    // segments of a reset start at them.  Only the newest checkpoint per name
    // is kept above; this keeps all of them.  Other checkpoints (e.g., the
    // saved_file proof) describe no snapshot, so they are never cuts.
    if (name !== SNAPSHOT_CHECKPOINT) return;
    this.db
      .prepare(
        `INSERT INTO history_cuts(seq, snapshot_seq) VALUES (?, ?)
         ON CONFLICT(seq) DO UPDATE SET
           snapshot_seq=COALESCE(excluded.snapshot_seq, history_cuts.snapshot_seq)`,
      )
      .run(seq, snapshotSeq != null && snapshotSeq >= seq ? snapshotSeq : null);
  };

  private deleteCheckpointsInSeqs = (seqs: number[]): void => {
    if (seqs.length == 0) {
      return;
    }
    const placeholders = seqs.map(() => "?").join(", ");
    this.db
      .prepare(`DELETE FROM stream_checkpoints WHERE seq IN (${placeholders})`)
      .run(...seqs);
    this.forgetSeqs(seqs);
  };

  // Deleted messages: forget their ids and the cuts they were part of.  An id
  // that is forgotten is no longer evidence that its message was accepted, so
  // the current history's ids are incomplete from then on, and
  // historyInclusion answers "unknown" rather than "absent".
  private forgetSeqs = (seqs: number[]): void => {
    let forgotten = 0;
    for (let i = 0; i < seqs.length; i += 500) {
      const chunk = seqs.slice(i, i + 500);
      const placeholders = chunk.map(() => "?").join(", ");
      forgotten += Number(
        this.db
          .prepare(`DELETE FROM message_ids WHERE seq IN (${placeholders})`)
          .run(...chunk).changes,
      );
      this.db
        .prepare(
          `DELETE FROM history_cuts WHERE seq IN (${placeholders}) OR snapshot_seq IN (${placeholders})`,
        )
        .run(...chunk, ...chunk);
    }
    if (forgotten > 0) {
      this.db
        .prepare(
          "UPDATE history_epochs SET ids_complete=0 WHERE last_seq IS NULL AND ids_complete=1",
        )
        .run();
    }
  };

  // in a transaction: the change is emitted after its COMMIT (028)
  private emitDelete = (rows, deferredChanges: ChangefeedOperation[]) => {
    this.countRemoved(rows);
    if (rows.length > 0) {
      const seqs = rows.map((row: { seq: number }) => row.seq);
      this.deleteCheckpointsInSeqs(seqs);
      deferredChanges.push({ op: "delete", seqs });
    }
  };

  // do whatever limit enforcement and throttling is needed when inserting one new message
  // with the given size; if size=0 assume not actually inserting a new message, and just
  // enforcingt current limits
  private enforceLimits = (
    size: number,
    deferredChanges: ChangefeedOperation[],
  ) => {
    if (
      size > 0 &&
      (this.conf.max_msgs_per_second > 0 || this.conf.max_bytes_per_second > 0)
    ) {
      const { msgs, bytes } = this.db
        .prepare(
          "SELECT COUNT(*) AS msgs, SUM(size) AS bytes FROM messages WHERE time >= ?",
        )
        .get(Date.now() / 1000 - 1) as { msgs: number; bytes: number };
      if (
        this.conf.max_msgs_per_second > 0 &&
        msgs > this.conf.max_msgs_per_second
      ) {
        throw new ConatError("max_msgs_per_second exceeded", {
          code: "reject",
        });
      }
      if (
        this.conf.max_bytes_per_second > 0 &&
        bytes > this.conf.max_bytes_per_second
      ) {
        throw new ConatError("max_bytes_per_second exceeded", {
          code: "reject",
        });
      }
    }

    if (this.conf.max_msgs > -1) {
      const length = this.length + (size > 0 ? 1 : 0);
      if (length > this.conf.max_msgs) {
        if (this.conf.discard_policy == "new") {
          if (size > 0) {
            throw new ConatError("max_msgs limit reached", { code: "reject" });
          }
        } else {
          // delete earliest messages to make room
          const rows = this.db
            .prepare(
              `DELETE FROM messages WHERE seq IN (SELECT seq FROM messages ORDER BY seq ASC LIMIT ?) RETURNING seq, size`,
            )
            .all(length - this.conf.max_msgs);
          this.emitDelete(rows, deferredChanges);
        }
      }
    }

    if (this.conf.max_age > 0) {
      const rows = this.db
        .prepare(
          `DELETE FROM messages WHERE seq IN (SELECT seq FROM messages WHERE time <= ?) RETURNING seq, size`,
        )
        .all((Date.now() - this.conf.max_age) / 1000);
      this.emitDelete(rows, deferredChanges);
    }

    if (this.conf.max_bytes > -1) {
      if (size > this.conf.max_bytes) {
        if (this.conf.discard_policy == "new") {
          if (size > 0) {
            throw new ConatError("max_bytes limit reached", { code: "reject" });
          }
        } else {
          // new message exceeds total, so this is the same as adding in the new message,
          // then deleting everything.
          const rows = this.db
            .prepare("DELETE FROM messages RETURNING seq, size")
            .all() as { seq: number; size: number }[];
          this.db.prepare("DELETE FROM stream_checkpoints").run();
          this.emitDelete(rows, deferredChanges);
        }
      } else {
        // delete all the earliest (in terms of seq number) messages
        // so that the sum of the remaining
        // sizes along with the new size is <= max_bytes.
        // Only enforce if actually inserting, or if current sum is over
        const totalSize = this.totalSize();
        const newTotal = totalSize + size;
        if (newTotal > this.conf.max_bytes) {
          const bytesToFree = newTotal - this.conf.max_bytes;
          let freed = 0;
          let lastSeqToDelete: number | null = null;

          for (const { seq, size: msgSize } of this.db
            .prepare(`SELECT seq, size FROM messages ORDER BY seq ASC`)
            .iterate() as any) {
            if (freed >= bytesToFree) break;
            freed += msgSize;
            lastSeqToDelete = seq;
          }

          if (lastSeqToDelete !== null) {
            if (this.conf.discard_policy == "new") {
              if (size > 0) {
                throw new ConatError("max_bytes limit reached", {
                  code: "reject",
                });
              }
            } else {
              const rows = this.db
                .prepare(
                  `DELETE FROM messages WHERE seq <= ? RETURNING seq, size`,
                )
                .all(lastSeqToDelete);
              this.emitDelete(rows, deferredChanges);
            }
          }
        }
      }
    }

    if (this.conf.allow_msg_ttl) {
      const rows = this.db
        .prepare(
          `DELETE FROM messages WHERE ttl IS NOT null AND time + ttl/1000 < ? RETURNING seq, size`,
        )
        .all(Date.now() / 1000);
      this.emitDelete(rows, deferredChanges);
    }

    if (this.conf.max_msg_size > -1 && size > this.conf.max_msg_size) {
      throw new ConatError(
        `max_msg_size of ${this.conf.max_msg_size} bytes exceeded`,
        { code: "reject" },
      );
    }
  };
}

function dbToMessage(
  x:
    | {
        seq: number;
        key?: string;
        time: number;
        compress: CompressionAlgorithm;
        encoding: DataEncoding;
        raw: Buffer;
        headers?: string;
        ttl?: number;
      }
    | undefined,
  // effective size of the stored message (see EFFECTIVE_SIZE_SQL)
  size: number,
): StoredMessage | undefined {
  if (x === undefined) {
    return x;
  }
  if (x.ttl && Date.now() - 1000 * x.time >= x.ttl) {
    // the actual record will get cleared eventually from the
    // database when enforceLimits is called.  For now we
    // just returned undefined.  The check here makes it so
    // ttl fully works as claimed, rather than "eventually", i.e.,
    // it can be used for a short-term lock, rather than just
    // being something for saving space longterm.
    return undefined;
  }
  return {
    seq: x.seq,
    time: x.time * 1000,
    key: x.key != null ? x.key : undefined,
    encoding: x.encoding,
    raw: handleDecompress(x, size),
    headers: parseStoredHeaders(x.headers),
  };
}

function handleDecompress(
  {
    raw,
    compress,
  }: {
    raw: Buffer;
    compress: CompressionAlgorithm;
  },
  size: number,
) {
  if (compress == CompressionAlgorithm.None) {
    return raw;
  } else if (compress == CompressionAlgorithm.Zstd) {
    return decompress(raw, decompressLimit(size));
  } else {
    throw Error(`unknown compression ${compress}`);
  }
}

interface CreateOptions extends StorageOptions {
  noCache?: boolean;
}

export const openPaths = new Set<string>();

export const cache = refCacheSync<CreateOptions, PersistentStream>({
  name: "persistent-storage-stream",
  createKey: ({ path }: CreateOptions) => path,
  createObject: (options: CreateOptions) => {
    // a parked connection (§4.8-§4.10) comes back intact, never a second one
    return adoptParked(options.path) ?? new PersistentStream(options);
  },
  // a poisoned stream is never handed out again: the next get tries to open
  // it anew, which its records refuse (028)
  isValid: (stream: PersistentStream) => !stream.isPoisoned(),
});

// Shutdown (028, SA F): commits what every open stream has queued, so the
// process can exit WITHOUT closing anything (a close checkpoints; each WAL is
// recovered at the next open).
export function flushAllPersistWrites(): void {
  for (const stream of openStreams.keys()) {
    try {
      stream.drainWriteQueue();
    } catch (err) {
      logger.warn("persist: flush at shutdown failed", { err: `${err}` });
    }
  }
}

// Releases one reference of a cached stream, once what it has queued is
// committed (§4.5).  The final reference then closes it, synchronously.
export function releaseDurably(stream: PersistentStream): void {
  stream.atWriteIdle(() => stream.close());
}

// Closes a stream this caller owns alone (pstream with noCache), once what
// it has queued is committed (§4.5).
export function closeDurably(stream: PersistentStream): void {
  stream.atWriteIdle(() => stream.close());
}

// Every LIVE disk connection (liveDiskConnections: from its creation until a
// close returned OK), not only the registered streams: a connection whose
// close failed or could not be armed, or whose open did not finish, is still
// open and is read back too.  A poisoned or unreadable one counts as
// unreadable (a failure for the acceptance gate).
function pragmaCheck(): {
  disk_connections: number;
  synchronous_full: number;
  wal_autocheckpoint_off: number;
  unreadable: number;
  registered_streams: number;
  unregistered_live: number;
} {
  const out = {
    disk_connections: 0,
    synchronous_full: 0,
    wal_autocheckpoint_off: 0,
    unreadable: 0,
    registered_streams: 0,
    unregistered_live: 0,
  };
  for (const [, { kind }] of openStreams) {
    if (kind === "disk") out.registered_streams += 1;
  }
  for (const stream of liveDiskConnections) {
    out.disk_connections += 1;
    if (openStreams.get(stream)?.kind !== "disk") out.unregistered_live += 1;
    const r = stream.readDurabilityPragmas();
    if (r == null) {
      out.unreadable += 1;
      continue;
    }
    if (r.synchronous === 2) out.synchronous_full += 1;
    if (r.walAutocheckpoint === 0) out.wal_autocheckpoint_off += 1;
  }
  return out;
}

export function getPersistentStreamDiagnostics() {
  const cacheInfo = cache.info();
  const referenceCounts = Object.values(cacheInfo.count);
  return {
    ...streamLifecycle,
    open_total: streamLifecycle.open_ephemeral + streamLifecycle.open_disk,
    open_paths: openPaths.size,
    cached_streams: referenceCounts.length,
    cached_references: referenceCounts.reduce((sum, count) => sum + count, 0),
    max_cached_references: Math.max(0, ...referenceCounts),
    sqlite_cache: {
      ephemeral: summarizeCacheSizes("ephemeral"),
      disk: summarizeCacheSizes("disk"),
      ephemeral_default_kib: DEFAULT_EPHEMERAL_SQLITE_CACHE_KIB,
      ephemeral_effective_kib: effectiveEphemeralSqliteCacheKiB(),
      ephemeral_override_kib: resolveEphemeralSqliteCacheKiB(),
    },
    open_stream_inventory: summarizeOpenStreams(Date.now()),
    // 028 B-2/B-3a
    durability: {
      ...durabilityHealth,
      poisoned_open_connections: poisonedStreams.size,
      parked_streams: parked.size,
      budget_refused_total: budgetStats.refused_total,
      msgid_conflicts_total: streamLifecycle.msgid_conflicts_total,
      startup_refused: (() => {
        const start = startupCheck?.();
        return start != null && !start.ok ? (start.reason ?? "refused") : null;
      })(),
      startup_overrides: startupCheck?.()?.overrides ?? [],
      // ALT-D2: the records root's path, dev/ino and T1 result (never the
      // sentinel token)
      startup_records: startupCheck?.()?.records ?? null,
      host_healthy:
        durabilityHealth.device_poisons_total == 0 &&
        !(startupCheck?.()?.ok === false),
    },
    // 028 B-3a: the runtime PRAGMA verification of every open disk
    // connection (read back now): all must be FULL with auto-checkpoint 0
    pragma_check: pragmaCheck(),
    // null: this process counts no commits (no write counter in the context)
    write_stats: writeCounter?.stats() ?? null,
  };
}

export interface SqliteFootprintSummary {
  databases: number;
  page_bytes: number;
  live_page_bytes: number;
  freelist_bytes: number;
  file_bytes: number;
  wal_bytes: number;
  shm_bytes: number;
  message_bytes: number;
  messages: number;
  errors: number;
}

function emptySqliteFootprintSummary(): SqliteFootprintSummary {
  return {
    databases: 0,
    page_bytes: 0,
    live_page_bytes: 0,
    freelist_bytes: 0,
    file_bytes: 0,
    wal_bytes: 0,
    shm_bytes: 0,
    message_bytes: 0,
    messages: 0,
    errors: 0,
  };
}

export function getPersistentStreamSqliteDiagnostics() {
  const started = Date.now();
  const result = {
    ephemeral: emptySqliteFootprintSummary(),
    disk: emptySqliteFootprintSummary(),
    duration_ms: 0,
  };
  for (const [stream, { kind }] of openStreams) {
    try {
      const footprint = stream.diagnosticSqliteFootprint();
      const summary = result[footprint.kind];
      summary.databases += 1;
      summary.page_bytes += footprint.page_bytes;
      summary.live_page_bytes += footprint.live_page_bytes;
      summary.freelist_bytes += footprint.freelist_bytes;
      summary.file_bytes += footprint.file_bytes;
      summary.wal_bytes += footprint.wal_bytes;
      summary.shm_bytes += footprint.shm_bytes;
      summary.message_bytes += footprint.message_bytes;
      summary.messages += footprint.messages;
    } catch {
      result[kind].errors += 1;
    }
  }
  result.duration_ms = Date.now() - started;
  return result;
}

// Of disk-backed streams whose database failed to close: it may still be
// open until this process exits.
const unclosedDiskPaths = new Set<string>();
const unclosedStreams = new Set<PersistentStream>();

// The local paths (without .db) of the disk-backed streams open in this
// process.
export function openDiskStreamPaths(): string[] {
  const paths: string[] = [...unclosedDiskPaths];
  for (const [stream, { kind }] of openStreams) {
    const path = stream.localPath();
    if (kind === "disk" && path != null) {
      paths.push(path);
    }
  }
  return paths;
}

export function pstream(
  options: StorageOptions & { noCache?: boolean },
): PersistentStream {
  return cache(options);
}

// whether enforcing conf's limits (enforceLimits(0)) can delete anything
function limitsCanDelete(conf: Configuration): boolean {
  return (
    conf.max_msgs > -1 ||
    conf.max_age > 0 ||
    conf.max_bytes > -1 ||
    !!conf.allow_msg_ttl
  );
}

function age(path: string) {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

function fileSize(path: string): number {
  try {
    const size = Number(statSync(path).size ?? 0);
    return Number.isFinite(size) && size > 0 ? size : 0;
  } catch {
    return 0;
  }
}

function isPlainRecord(
  value: JSONValue | undefined,
): value is { [key: string]: JSONValue } {
  return value != null && typeof value === "object" && !Array.isArray(value);
}
