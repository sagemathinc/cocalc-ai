/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Bounded audit of refused cloud /home repair calls (repair-rpc.ts): every
// refusal still happens, but a caller can't flood the audit log or the
// hub's database pool.
//
// - Key (actor, code): an account id (or "invalid") and the fixed refusal
//   code. The requested bay or volume doesn't make a new key.
// - Per one-minute window, the first refusal per key is written in full
//   (central_log cloud_home_repair_refused); later ones are counted.
// - When the window ends (at the next refusal for that key, or in the
//   sweep), one summary row is written (cloud_home_repair_refused_summary):
//   the code, the actor, the window, the exact suppressed count, up to 10
//   distinct target samples, and distinct_targets_capped (exact up to 10,
//   else "more than 10"; computed, never stored as a number).
// - Exactly once: the audit rows are written on the same client, in the
//   same transaction, as the counter changes they account for, together
//   with a receipt of the batch (its id). A failure rolls all of it back.
// - Group commit, per actor: a process writes at most one transaction at a
//   time per actor (all its codes, and its hourly probe count, together),
//   and at most 2 such transactions at a time overall, limited before a
//   connection is checked out. Refusals that arrive meanwhile join the
//   next batch.
// - Bounded wait: a refusal waits for the write that includes it at most
//   5 seconds (REFUSAL_AUDIT_WAIT_MS), then returns (the refusal itself
//   always happens). A failed write keeps its batch, with the same id, the
//   same time (its window and hour) and nothing added, and retries it
//   before the actor's next batch, and in the sweep. As a COMMIT that
//   failed may still have committed, the retry first looks for its
//   receipt: found, it is done. The rows a retry writes say flush_retried.
// - Every process retries its own failed batches (1 s, doubling, at most a
//   minute): the RPCs run on every hub API worker, the sweep only on the
//   primary. A batch that failed 3 times no longer holds newer refusals
//   back. A batch is never dropped for its age on this host's clock: it
//   is retried (at most once a minute) until the database answers, and
//   the database time decides then (below). At most 3 failed batches are
//   kept per actor.
// - Late rows: a retried batch keeps the window its first write read. If
//   that window was summarized meanwhile, or a later one opened, its
//   refusals go into a summary row for that window with late: true. A
//   window's count is the sum of its summary rows, plus its full row(s):
//   a late row is a retried batch, or a first write that raced another
//   process. (If the window's counter was pruned meanwhile, 24 hours idle,
//   a retry opens the window again: a second full row for it, flagged
//   flush_retried.)
// - Shutdown: on SIGTERM, SIGINT, SIGHUP or SIGQUIT the process's shutdown
//   owner (@cocalc/conat/process-shutdown) runs
//   flushRepairRefusalsOnShutdown first: pending batches are written, for
//   at most REFUSAL_AUDIT_WAIT_MS, and what remains is logged (ids and
//   counts only), before the process ends. On an exit through Node's exit
//   path (process.exit, or the event loop ending), whatever is still
//   pending is logged synchronously. Only an uncatchable end (SIGKILL, a
//   crash of the runtime) loses pending counts without a log line.
//   Otherwise counts are exact unless the hub dies while the database is
//   refusing writes (logged). A retry more than 24 hours (database time)
//   after its first attempt whose receipt is missing (receipts are pruned
//   after 48 hours) may or may not have committed: never written again,
//   one cloud_home_repair_refused_unknown row instead (per code: window,
//   count, distinct targets), not part of any window's sum.
// - Probing: a caller with more than 50 refused repair calls in a clock
//   hour gets one admin alert per UTC day: a claim row, unique per actor
//   and day, inserted in the counting transaction; only its inserter
//   schedules delivery. Delivery runs outside that transaction (the sweep,
//   and right after the write): the message is stored in the same
//   transaction that marks the claim delivered. A confirmed site admin's
//   claim is closed without an alert. When the role can't be read, the
//   alert is sent, labeled "admin check failed / role unknown".
// - Retention: idle refusal counters (nothing owed) are pruned 24 hours
//   after their window, hourly probe counts, batch receipts and closed
//   claims after 48 hours, in bounded batches; a counter that owes a
//   summary and a pending claim are never pruned; a claim still pending
//   after 7 days is expired (logged, ids only), then pruned as closed.

import getLogger from "@cocalc/backend/logger";
import getPool from "@cocalc/database/pool";
import type { PoolClient } from "@cocalc/database/pool";
import isAdmin from "@cocalc/server/accounts/is-admin";
import adminAlert from "@cocalc/server/messages/admin-alert";
import { afterMessageCommitted } from "@cocalc/server/messages/send";
import { isValidUUID } from "@cocalc/util/misc";
import {
  installShutdownOwner,
  registerShutdownStep,
  registerShutdownSync,
} from "@cocalc/conat/process-shutdown";
import { randomUUID } from "node:crypto";
import { writeSync } from "node:fs";

const logger = getLogger("server:compute:cloud-home:repair-refusals");

export const REFUSAL_WINDOW_MS = 60_000;
/** (tests shorten it) */
let windowMs = REFUSAL_WINDOW_MS;
export const MAX_SAMPLES = 10;
export const PROBING_THRESHOLD = 50;
export const MORE_THAN_10 = "more than 10";
export const REFUSAL_COUNTER_RETENTION_HOURS = 24;
export const PROBE_COUNTER_RETENTION_HOURS = 48;
export const PROBE_CLAIM_RETENTION_HOURS = 48;
/** a claim still undelivered after this is expired (logged) */
export const PROBE_CLAIM_EXPIRE_DAYS = 7;
export const RECEIPT_RETENTION_HOURS = 48;
/** how long a refusal waits for its audit write; also the shutdown flush */
export const REFUSAL_AUDIT_WAIT_MS = 5_000;
/** counting transactions at a time, per process */
export const MAX_CONCURRENT_WRITES = 2;
const BATCH = 500;
const SWEEP_BATCHES = 20;

export interface RefusalTarget {
  bay_id: string;
  volume_id: string;
}

/** distinct targets: exact up to 10, else "more than 10" */
export function distinctTargetsCapped(
  samples: RefusalTarget[],
  overflow: boolean,
): number | typeof MORE_THAN_10 {
  return overflow ? MORE_THAN_10 : samples.length;
}

function sameTarget(a: RefusalTarget, b: RefusalTarget): boolean {
  return a.bay_id === b.bay_id && a.volume_id === b.volume_id;
}

interface Sampled {
  samples: RefusalTarget[];
  overflow: boolean;
}

function addSample(into: Sampled, target: RefusalTarget): Sampled {
  if (into.samples.some((s) => sameTarget(s, target))) return into;
  if (into.samples.length < MAX_SAMPLES) {
    return { samples: [...into.samples, target], overflow: into.overflow };
  }
  return { samples: into.samples, overflow: true };
}

function merge(into: Sampled, from: Sampled): Sampled {
  let out: Sampled = {
    samples: into.samples,
    overflow: into.overflow || from.overflow,
  };
  for (const t of from.samples) out = addSample(out, t);
  return out;
}

function actorKey(account_id?: string): string {
  return account_id && isValidUUID(account_id) ? account_id : "invalid";
}

type Db = Pick<PoolClient, "query">;

/** An audit row, in the caller's transaction (central_log's own shape:
 * kept a year). */
async function auditRow(db: Db, event: string, value: object): Promise<void> {
  await db.query(
    `INSERT INTO central_log(id, event, value, time, expire)
     VALUES (gen_random_uuid(), $1, $2, NOW(), NOW() + INTERVAL '1 YEAR')`,
    [event, value],
  );
}

interface CounterRow extends Sampled {
  actor_key: string;
  code: string;
  window_start: Date;
  suppressed_count: number;
  flush_retried?: boolean;
  late?: boolean;
}

async function writeSummary(db: Db, row: CounterRow): Promise<void> {
  await auditRow(db, "cloud_home_repair_refused_summary", {
    actor_account_id: row.actor_key === "invalid" ? null : row.actor_key,
    code: row.code,
    window_start: new Date(row.window_start).toISOString(),
    window_end: new Date(
      new Date(row.window_start).valueOf() + windowMs,
    ).toISOString(),
    suppressed_count: Number(row.suppressed_count),
    distinct_targets_capped: distinctTargetsCapped(
      row.samples ?? [],
      !!row.overflow,
    ),
    samples: row.samples ?? [],
    ...(row.flush_retried ? { flush_retried: true } : {}),
    ...(row.late ? { late: true } : {}),
  });
}

// ---------- group commit, per actor ----------

/** refusals of one code not yet written */
interface CodeBatch extends Sampled {
  count: number;
  /** the full row of its first refusal (written if it opens a window) */
  full: Record<string, unknown>;
  /** the window it belongs to, as its first write read it (kept across
   * retries: a retry never moves it to a later window) */
  window?: Date;
}

interface ActorBatch {
  /** the same on every retry: its receipt tells whether it committed */
  id: string;
  /** when it arrived (for a lost batch's log line) */
  first: Date;
  /** the database time of its first write attempt: its minute, hour and
   * day, kept across retries */
  at?: Date;
  attempts: number;
  codes: Map<string, CodeBatch>;
  probe: Sampled & { count: number };
  /** refusals waiting for it (each leaves after REFUSAL_AUDIT_WAIT_MS) */
  waiters: Set<() => void>;
}

interface ActorState {
  /** never attempted: new refusals join it */
  open?: ActorBatch;
  /** attempted, outcome unknown, oldest first: each retried as it is,
   * nothing joins it */
  uncertain: ActorBatch[];
  /** past the horizon, outcome unknown: its durable row not yet written
   * (visible to shutdown and exit until then) */
  markers: ActorBatch[];
  /** being written now */
  writing?: ActorBatch;
  flushing?: Promise<void>;
  retry?: ReturnType<typeof setTimeout>;
}

/** a batch failing this often no longer holds back newer ones */
export const POISON_ATTEMPTS = 3;
/** failed batches kept per actor (beyond it, newer refusals wait) */
const MAX_UNCERTAIN = 3;
/** the retry of a failed batch, in every process: 1 s, doubling, at most
 * a minute (no new refusal and no sweep needed) */
export const RETRY_BASE_MS = 1_000;
const RETRY_MAX_MS = 60_000;

const actors = new Map<string, ActorState>();
/** (tests: no retry timers once a test ended) */
let stopped = false;

export const __test__ = {
  setWindowMs(ms: number) {
    windowMs = ms;
  },
  setUncertainHorizonMs(ms: number) {
    uncertainHorizonMs = ms;
  },
  stopRetries() {
    stopped = true;
    for (const state of actors.values()) {
      if (state.retry) clearTimeout(state.retry);
      state.retry = undefined;
    }
  },
};

function newBatch(): ActorBatch {
  return {
    id: randomUUID(),
    first: new Date(),
    attempts: 0,
    codes: new Map(),
    probe: { count: 0, samples: [], overflow: false },
    waiters: new Set(),
  };
}

// at most MAX_CONCURRENT_WRITES counting transactions per process, taken
// before a connection is checked out (the rest of the pool stays free)
let writing = 0;
const writeQueue: Array<() => void> = [];

async function acquireWrite(): Promise<void> {
  if (writing < MAX_CONCURRENT_WRITES) {
    writing += 1;
    return;
  }
  await new Promise<void>((resolve) => writeQueue.push(resolve));
}

function releaseWrite(): void {
  const next = writeQueue.shift();
  if (next) next();
  else writing -= 1;
}

/** a connection within REFUSAL_AUDIT_WAIT_MS, else an error (a connection
 * that comes later is released at once) */
async function connectWithinBound(): Promise<PoolClient> {
  const pending = getPool().connect();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("no database connection in time")),
          REFUSAL_AUDIT_WAIT_MS,
        );
        timer.unref?.();
      }),
    ]);
  } catch (err) {
    void pending.then(
      (client) => client.release(),
      () => {},
    );
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/** Record one refusal. Resolves once the write that includes it committed,
 * or failed, or after REFUSAL_AUDIT_WAIT_MS, whichever is first. Never
 * throws: the refusal itself always happens. */
export async function recordRepairRefusal({
  account_id,
  code,
  target,
  full,
}: {
  account_id?: string;
  code: string;
  target: RefusalTarget;
  full: Record<string, unknown>;
}): Promise<void> {
  installShutdownFlush();
  const key = actorKey(account_id);
  const state = actors.get(key) ?? { uncertain: [], markers: [] };
  actors.set(key, state);
  const batch = (state.open ??= newBatch());
  const codeBatch = batch.codes.get(code);
  if (codeBatch) {
    Object.assign(codeBatch, addSample(codeBatch, target));
    codeBatch.count += 1;
  } else {
    batch.codes.set(code, {
      count: 1,
      full,
      samples: [target],
      overflow: false,
    });
  }
  Object.assign(batch.probe, addSample(batch.probe, target));
  batch.probe.count += 1;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await new Promise<void>((resolve) => {
    const waiter = () => {
      clearTimeout(timer);
      batch.waiters.delete(waiter);
      resolve();
    };
    batch.waiters.add(waiter);
    // (it leaves the batch then: nothing is held per waiting refusal)
    timer = setTimeout(waiter, REFUSAL_AUDIT_WAIT_MS);
    timer.unref?.();
    void startFlush(key);
  });
}

function startFlush(key: string): Promise<void> {
  const state = actors.get(key);
  if (!state) return Promise.resolve();
  if (state.retry) {
    clearTimeout(state.retry);
    state.retry = undefined;
  }
  state.flushing ??= flushActor(key, state)
    .catch((err) =>
      logger.error("cloud /home repair refusal writer failed", {
        actor_key: key,
        err: `${err}`.slice(0, 200),
      }),
    )
    .finally(() => {
      state.flushing = undefined;
      if (!state.open && !state.uncertain.length && !state.markers.length) {
        actors.delete(key);
      } else if (state.open && !blocked(state)) {
        // (refusals that arrived as the writer ended: written now)
        void startFlush(key);
      } else {
        scheduleRetry(key, state);
      }
    });
  return state.flushing;
}

/** pending batches are retried in this process, whatever else happens */
function scheduleRetry(key: string, state: ActorState) {
  if (state.retry || stopped) return;
  const attempts = Math.max(0, ...state.uncertain.map((b) => b.attempts));
  const delay = Math.min(
    RETRY_MAX_MS,
    RETRY_BASE_MS * 2 ** Math.max(0, Math.min(attempts - 1, 10)),
  );
  state.retry = setTimeout(() => {
    state.retry = undefined;
    void startFlush(key);
  }, delay);
  state.retry.unref?.();
}

function resolveWaiters(batch?: ActorBatch) {
  for (const resolve of [...(batch?.waiters ?? [])]) resolve();
}

/** One writer per actor: the failed batches (oldest first), then what is
 * open. A failed batch holds newer refusals back until it failed
 * POISON_ATTEMPTS times. Each batch is tried at most once a run. */
async function flushActor(key: string, state: ActorState): Promise<void> {
  const tried = new Set<ActorBatch>();
  for (;;) {
    let batch = state.uncertain.find((b) => !tried.has(b));
    if (!batch) {
      if (!state.open || blocked(state)) break;
      batch = state.open;
      state.open = undefined;
    }
    tried.add(batch);
    if (loggedLost.has(batch)) {
      // (already reported, by a shutdown's scan: never written as well)
      removeUncertain(state, batch);
      resolveWaiters(batch);
      continue;
    }
    let result: WriteResult;
    state.writing = batch;
    try {
      result = await writeBatch(key, batch);
    } catch (err) {
      state.writing = undefined;
      batch.attempts += 1;
      if (!state.uncertain.includes(batch)) state.uncertain.push(batch);
      logger.error("cloud /home repair refusals not audited yet (retried)", {
        actor_key: key,
        batch_id: batch.id,
        attempts: batch.attempts,
        err: `${err}`.slice(0, 200),
      });
      resolveWaiters(batch);
      continue;
    }
    if (result === "reported") {
      // (already reported lost by a shutdown's scan, never written)
      state.writing = undefined;
      removeUncertain(state, batch);
      resolveWaiters(batch);
      continue;
    }
    if (result === "unknown") {
      // (a marker until its row or its log line is written)
      state.markers.push(batch);
      state.writing = undefined;
      removeUncertain(state, batch);
      resolveWaiters(batch);
      await recordUnknown(key, batch);
      state.markers.splice(state.markers.indexOf(batch), 1);
      continue;
    }
    state.writing = undefined;
    removeUncertain(state, batch);
    resolveWaiters(batch);
    if (result.alertDue) {
      void deliverProbingAlerts().catch((err) =>
        logger.warn("cloud /home repair probing alert not delivered yet", {
          err: `${err}`.slice(0, 200),
        }),
      );
    }
  }
  // (held back by a failed batch: not written in this run, nobody waits)
  resolveWaiters(state.open);
}

/** a failed batch holds newer refusals back (until it failed
 * POISON_ATTEMPTS times; at most MAX_UNCERTAIN are kept) */
function blocked(state: ActorState): boolean {
  return (
    state.uncertain.some((b) => b.attempts < POISON_ATTEMPTS) ||
    state.uncertain.length >= MAX_UNCERTAIN
  );
}

function removeUncertain(state: ActorState, batch: ActorBatch) {
  const i = state.uncertain.indexOf(batch);
  if (i >= 0) state.uncertain.splice(i, 1);
}

/** batches already logged as lost (logged once) */
const loggedLost = new WeakSet<ActorBatch>();

function lostEntries(key: string, batch: ActorBatch, why: string) {
  return [...batch.codes].map(([code, b]) => ({
    why,
    actor_key: key,
    code,
    // (the window it belongs to, once a write read it)
    window_start: (b.window ?? batch.at ?? batch.first).toISOString(),
    count: b.count,
    distinct_targets_capped: distinctTargetsCapped(b.samples, b.overflow),
  }));
}

/** A batch past the horizon with no receipt (see writeBatch): it may or
 * may not have committed, so it is never written again. One durable row
 * per batch (cloud_home_repair_refused_unknown, its id the batch id, so a
 * repeat writes nothing), in its own transaction; if that fails, a log
 * line with the same fields. Ids and counts only; not part of any window's
 * sum. */
function unknownPayload(key: string, batch: ActorBatch) {
  return {
    actor_account_id: key === "invalid" ? null : key,
    batch_id: batch.id,
    attempts: batch.attempts,
    reason: "receipt horizon passed",
    codes: [...batch.codes].map(([code, b]) => ({
      code,
      window_start: (b.window ?? batch.at ?? batch.first).toISOString(),
      count: b.count,
      distinct_targets_capped: distinctTargetsCapped(b.samples, b.overflow),
    })),
  };
}

async function recordUnknown(key: string, batch: ActorBatch): Promise<void> {
  const value = unknownPayload(key, batch);
  try {
    await acquireWrite();
    try {
      const client = await connectWithinBound();
      try {
        await client.query(
          `INSERT INTO central_log(id, event, value, time, expire)
           VALUES ($1, 'cloud_home_repair_refused_unknown', $2, NOW(),
                   NOW() + INTERVAL '1 YEAR')
           ON CONFLICT (id) DO NOTHING`,
          [batch.id, value],
        );
      } finally {
        client.release();
      }
    } finally {
      releaseWrite();
    }
  } catch {
    // (the row may still have been written: a lost answer). Unless it was
    // already reported (a shutdown's scan), now and synchronously: the
    // process may die by a signal right after this
    if (!loggedLost.has(batch)) {
      loggedLost.add(batch);
      const message =
        "cloud /home repair refusals: outcome unknown (write unconfirmed)";
      writeStderr(`${message} ${JSON.stringify(value)}\n`);
      logger.error(message, value);
    }
  }
  // (accounted for: the row, or the line)
  loggedLost.add(batch);
}

/** The batch's receipt, counters, audit rows and probing claim, in one
 * transaction. Returns whether this write claimed a probing alert. */
/** A batch first attempted longer ago than this (database time) whose
 * receipt is missing has an unknown outcome: it may have committed, and
 * its receipt been pruned (RECEIPT_RETENTION_HOURS) since. It is never
 * written again (recordUnknown). */
export const UNCERTAIN_HORIZON_HOURS = 24;
/** (tests shorten it) */
let uncertainHorizonMs = UNCERTAIN_HORIZON_HOURS * 60 * 60 * 1000;

/** written, with whether it claimed a probing alert; or its outcome is
 * unknown (not written again) */
type WriteResult = { alertDue: boolean } | "unknown" | "reported";

async function writeBatch(
  key: string,
  batch: ActorBatch,
): Promise<WriteResult> {
  // A batch without a time that a shutdown's scan reported "lost (not
  // audited)" is never written: checked after every wait before it gets
  // its time (the report can only happen during a wait), so the label is
  // true. Once it has its time, a report says "outcome unknown" instead.
  const reported = () => !batch.at && loggedLost.has(batch);
  await acquireWrite();
  try {
    if (reported()) return "reported";
    const client = await connectWithinBound();
    let broken: Error | undefined;
    try {
      if (reported()) return "reported";
      await client.query("BEGIN");
      if (reported()) {
        await client.query("ROLLBACK");
        return "reported";
      }
      // (no time yet: no attempt reached the receipt, so none committed)
      const firstAttempt = !batch.at;
      if (!batch.at) {
        const { rows } = await client.query("SELECT NOW() AS at");
        if (reported()) {
          await client.query("ROLLBACK");
          return "reported";
        }
        batch.at = rows[0].at as Date;
      }
      const at = batch.at;
      // the receipt first: there already, the batch committed (done)
      const { rows: receipt } = await client.query(
        `INSERT INTO compute_cloud_volume_repair_refusal_receipts
           (batch_id, actor_key, created)
         VALUES ($1, $2, NOW())
         ON CONFLICT (batch_id) DO NOTHING
         RETURNING batch_id,
                   clock_timestamp() - $3::timestamptz > ($4::bigint * interval '1 millisecond') AS beyond`,
        [batch.id, key, at, uncertainHorizonMs],
      );
      if (!receipt.length) {
        await client.query("ROLLBACK");
        return { alertDue: false };
      }
      // no receipt, and older than the horizon (database time, now, not at
      // BEGIN): it may have committed and its receipt been pruned since
      if (!firstAttempt && receipt[0].beyond) {
        await client.query("ROLLBACK");
        return "unknown";
      }
      const retried = batch.attempts > 0;
      for (const [code, b] of batch.codes) {
        await writeCode(client, key, code, b, at, retried);
      }
      const alertDue = await writeProbe(client, key, batch, at);
      await client.query("COMMIT");
      return { alertDue };
    } catch (err) {
      await client.query("ROLLBACK").catch((rollbackErr) => {
        broken = rollbackErr;
      });
      throw err;
    } finally {
      client.release(broken);
    }
  } finally {
    releaseWrite();
  }
}

/** One code of a batch: joins its window, or opens a new one, or (its
 * window already summarized, or a later one opened) writes a late row for
 * its window. */
async function writeCode(
  client: Db,
  key: string,
  code: string,
  b: CodeBatch,
  at: Date,
  retried: boolean,
): Promise<void> {
  // (the row, created if missing, and locked, in one statement: a prune
  //  can't remove it in between)
  const { rows } = await client.query(
    `INSERT INTO compute_cloud_volume_repair_refusal_counters
       (actor_key, code, window_start, suppressed_count, samples, overflow,
        flush_retried, closed)
     VALUES ($1, $2, 'epoch', 0, '[]'::jsonb, false, false, false)
     ON CONFLICT (actor_key, code) DO UPDATE SET actor_key=EXCLUDED.actor_key
     RETURNING actor_key, code, window_start, suppressed_count, samples,
               overflow, flush_retried, closed`,
    [key, code],
  );
  const row = rows[0];
  const current = new Date(row.window_start).valueOf();
  const time = at.valueOf();
  const late = (window_start: Date) =>
    // (all of this batch's refusals: the window's count is the sum of its
    //  summary rows, plus its full row)
    writeSummary(client, {
      actor_key: key,
      code,
      window_start,
      suppressed_count: b.count,
      samples: b.samples,
      overflow: b.overflow,
      flush_retried: retried,
      late: true,
    });
  if (!b.window) {
    if (time < current) {
      // (a retry whose first attempt never read the row, after a later
      //  window opened: its own time stands for its window)
      await late(at);
      return;
    }
    b.window = time < current + windowMs ? new Date(current) : new Date(time);
  }
  const window = b.window.valueOf();
  if (window < current) {
    // a later window opened since (another worker, or a retry's delay)
    await late(b.window);
    return;
  }
  if (window === current || time < current + windowMs) {
    if (row.closed) {
      // (already summarized: a second row for the same window)
      await late(new Date(current));
      return;
    }
    const next = merge(
      { samples: row.samples ?? [], overflow: !!row.overflow },
      b,
    );
    await client.query(
      `UPDATE compute_cloud_volume_repair_refusal_counters
          SET suppressed_count=suppressed_count + $3, samples=$4::jsonb,
              overflow=$5, flush_retried=flush_retried OR $6
        WHERE actor_key=$1 AND code=$2`,
      [
        key,
        code,
        b.count,
        JSON.stringify(next.samples),
        next.overflow,
        retried,
      ],
    );
    return;
  }
  // a new window: the last one's summary if owed, this one's first refusal
  // in full, the rest counted
  if (Number(row.suppressed_count) > 0) await writeSummary(client, row);
  await auditRow(
    client,
    "cloud_home_repair_refused",
    retried ? { ...b.full, flush_retried: true } : b.full,
  );
  await client.query(
    `UPDATE compute_cloud_volume_repair_refusal_counters
        SET window_start=$3, suppressed_count=$4, samples=$5::jsonb,
            overflow=$6, flush_retried=$7, closed=false
      WHERE actor_key=$1 AND code=$2`,
    [
      key,
      code,
      b.window,
      b.count - 1,
      JSON.stringify(b.samples),
      b.overflow,
      retried && b.count > 1,
    ],
  );
}

/** The batch's clock-hour probe count; past 50, the day's claim (only its
 * inserter returns true). */
async function writeProbe(
  client: Db,
  key: string,
  batch: ActorBatch,
  at: Date,
): Promise<boolean> {
  const { rows } = await client.query(
    `INSERT INTO compute_cloud_volume_repair_probe_counters
       (actor_key, hour_start, refusals, samples, overflow)
     VALUES ($1, date_trunc('hour', $2::timestamptz AT TIME ZONE 'UTC'), 0, '[]'::jsonb, false)
     ON CONFLICT (actor_key, hour_start) DO UPDATE SET actor_key=EXCLUDED.actor_key
     RETURNING hour_start, refusals, samples, overflow,
               to_char($2::timestamptz AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day`,
    [key, at],
  );
  const hour = rows[0];
  const sampled = merge(
    { samples: hour.samples ?? [], overflow: !!hour.overflow },
    batch.probe,
  );
  const refusals = Number(hour.refusals) + batch.probe.count;
  await client.query(
    `UPDATE compute_cloud_volume_repair_probe_counters
        SET refusals=$3, samples=$4::jsonb, overflow=$5
      WHERE actor_key=$1 AND hour_start=$2`,
    [
      key,
      hour.hour_start,
      refusals,
      JSON.stringify(sampled.samples),
      sampled.overflow,
    ],
  );
  if (refusals <= PROBING_THRESHOLD) return false;
  // (one per actor per UTC day: the primary key decides, durably)
  const { rows: claimed } = await client.query(
    `INSERT INTO compute_cloud_volume_repair_probe_alerts
       (actor_key, day, state, refusals, hour_start, distinct_targets_capped,
        created, attempts)
     VALUES ($1, $2, 'pending', $3, $4, $5, NOW(), 0)
     ON CONFLICT (actor_key, day) DO NOTHING RETURNING actor_key`,
    [
      key,
      hour.day,
      refusals,
      hour.hour_start,
      `${distinctTargetsCapped(sampled.samples, sampled.overflow)}`,
    ],
  );
  return claimed.length > 0;
}

// ---------- shutdown ----------

let shutdownInstalled = false;

function installShutdownFlush(): void {
  // (not in tests: they call logLostOnExit directly)
  if (shutdownInstalled || process.env.JEST_WORKER_ID) return;
  shutdownInstalled = true;
  // (a step of the process's shutdown, process-shutdown.ts: on a signal,
  //  pending batches are written, at most REFUSAL_AUDIT_WAIT_MS, and what
  //  remains is logged, before the process ends)
  installShutdownOwner();
  registerShutdownStep({
    name: "cloud /home repair refusal audit",
    phase: "flush",
    run: () => flushRepairRefusalsOnShutdown(),
  });
  // (just before the end, whichever way: also what arrived after the flush
  //  step, or once the shutdown had begun)
  registerShutdownSync("cloud /home repair refusal audit", (why) =>
    logLostOnExit(writeStderr, why),
  );
  // (any other exit through Node's exit path: what is still pending is
  //  logged now, synchronously)
  process.once("exit", () => logLostOnExit());
}

/** Synchronous: the process is exiting (no more I/O after this). */
const writeStderr = (line: string) => {
  try {
    writeSync(2, line);
  } catch {
    // (stderr closed: nothing more can be done)
  }
};

/** Synchronous: whatever is still pending is accounted for now (each batch
 * once), on stderr (writeSync: it reaches the file before the process
 * dies by a signal, whatever the logger's set up) and to the logger. A
 * batch that reached the database (it has a time) may have committed:
 * "outcome unknown"; one that didn't: "lost (not audited)"; a marker past
 * the horizon: its unknown payload. Ids and counts only. */
export function logLostOnExit(
  write: (line: string) => void = writeStderr,
  why = "exit",
): void {
  for (const [key, state] of actors) {
    for (const batch of state.markers) {
      if (loggedLost.has(batch)) continue;
      loggedLost.add(batch);
      const entry = { why, ...unknownPayload(key, batch) };
      const message =
        "cloud /home repair refusals: outcome unknown (write unconfirmed)";
      write(`${message} ${JSON.stringify(entry)}\n`);
      logger.error(message, entry);
    }
    // (reported, the open batch is detached: a refusal arriving later
    //  starts a new one, which a later scan reports; a reported batch is
    //  never changed or written again)
    const open = state.open;
    if (open && !loggedLost.has(open)) {
      state.open = undefined;
      resolveWaiters(open);
    }
    for (const batch of [state.writing, ...state.uncertain, open]) {
      if (!batch || loggedLost.has(batch)) continue;
      loggedLost.add(batch);
      const message = batch.at
        ? "cloud /home repair refusals: outcome unknown (may or may not have committed)"
        : "cloud /home repair refusals lost (not audited)";
      for (const entry of lostEntries(key, batch, why)) {
        write(`${message} ${JSON.stringify(entry)}\n`);
        logger.error(message, entry);
      }
    }
  }
}

/** Write what is pending, for at most REFUSAL_AUDIT_WAIT_MS (never longer,
 * also with the database down); what is still pending then is logged as
 * lost. */
export async function flushRepairRefusalsOnShutdown(
  timeoutMs = REFUSAL_AUDIT_WAIT_MS,
): Promise<void> {
  await withinBound(flushAllActors(), timeoutMs);
  logLostOnExit(writeStderr, "shutdown");
}

/** waits for `work`, at most `ms` (it goes on after that) */
async function withinBound(work: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      work.catch(() => {}),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** every actor's pending batches (a failed one stays, for the next pass) */
async function flushAllActors(): Promise<void> {
  // (an actor already writing: that write first, then what remains)
  for (let pass = 0; pass < 2; pass++) {
    const keys = [...actors.keys()];
    await Promise.all(keys.map((key) => startFlush(key)));
  }
}

// ---------- probing alerts ----------

type Role = "admin" | "user" | "unknown";

/** an account's role, or "unknown" when it couldn't be read */
async function roleOf(key: string): Promise<Role> {
  if (key === "invalid") return "user";
  try {
    return (await isAdmin(key)) ? "admin" : "user";
  } catch {
    return "unknown";
  }
}

/** Deliver pending probing alerts (the sweep; also right after a write
 * that claimed one), each in its own transaction on one connection.
 * Returns how many were delivered. */
export function deliverProbingAlerts(): Promise<number> {
  // (one pass at a time per process: a call during a pass runs after it)
  const run = (delivering ?? Promise.resolve(0))
    .catch(() => 0)
    .then(() => deliverPass());
  delivering = run;
  void run
    .catch(() => {})
    .finally(() => {
      if (delivering === run) delivering = undefined;
    });
  return run;
}

let delivering: Promise<number> | undefined;

async function deliverPass(): Promise<number> {
  const { rows } = await getPool().query(
    `SELECT actor_key, day FROM compute_cloud_volume_repair_probe_alerts
      WHERE state='pending' ORDER BY attempts, created LIMIT 20`,
  );
  let delivered = 0;
  for (const { actor_key, day } of rows) {
    // (the role first, outside any transaction)
    const role = await roleOf(actor_key);
    const message_id = await deliverOne(actor_key, day, role);
    if (message_id != null) {
      delivered += 1;
      // (unread counts and the admins' notices, now that it exists)
      await afterMessageCommitted(message_id);
    }
  }
  return delivered;
}

function probingAlertBody(
  actor_key: string,
  alert: {
    refusals: number;
    hour_start: Date;
    distinct_targets_capped: string;
  },
  role: Role,
): string {
  const who =
    actor_key === "invalid" ? "Unidentified callers" : `Account ${actor_key}`;
  const unknown =
    role === "unknown"
      ? "Admin check failed / role unknown: this account's role couldn't be read, so this alert is sent (it may be a site admin). "
      : "";
  return `${unknown}${who} made ${alert.refusals} refused cloud /home repair calls in the clock hour from ${new Date(alert.hour_start).toISOString()} (distinct targets: ${alert.distinct_targets_capped}). Not a page; see the cloud_home_repair_refused audit rows.`;
}

async function deliverOne(
  actor_key: string,
  day: string,
  role: Role,
): Promise<number | undefined> {
  const client = await getPool().connect();
  let broken: Error | undefined;
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      `SELECT refusals, hour_start, distinct_targets_capped
         FROM compute_cloud_volume_repair_probe_alerts
        WHERE actor_key=$1 AND day=$2 AND state='pending'
        FOR UPDATE SKIP LOCKED`,
      [actor_key, day],
    );
    const alert = rows[0];
    if (!alert) {
      await client.query("ROLLBACK");
      return undefined;
    }
    if (role === "admin") {
      // (a confirmed admin's own refusals never raise it: closed without)
      await client.query(
        `UPDATE compute_cloud_volume_repair_probe_alerts
            SET state='admin', closed_at=NOW()
          WHERE actor_key=$1 AND day=$2`,
        [actor_key, day],
      );
      await client.query("COMMIT");
      return undefined;
    }
    // (a failed send doesn't abort the transaction: its failure is recorded)
    await client.query("SAVEPOINT probing_send");
    let message_id: number | undefined;
    let error: string | undefined;
    try {
      message_id = await adminAlert({
        subject: `repair RPC probing: ${actor_key}, ${day}`,
        body: probingAlertBody(actor_key, alert, role),
        errorOnFail: true,
        dedupBySubject: true,
        dedupMinutes: 24 * 60,
        client,
      });
      if (message_id == null) error = "no recipient";
    } catch (err) {
      await client.query("ROLLBACK TO SAVEPOINT probing_send");
      error = "send failed";
      logger.warn("cloud /home repair probing alert not sent (retried)", {
        actor_key,
        err: `${err}`.slice(0, 200),
      });
    }
    if (message_id == null) {
      // (never closed without a message: retried by the sweep)
      await client.query(
        `UPDATE compute_cloud_volume_repair_probe_alerts
            SET attempts=attempts + 1, last_error=$3
          WHERE actor_key=$1 AND day=$2`,
        [actor_key, day, error ?? "send failed"],
      );
      await client.query("COMMIT");
      return undefined;
    }
    await client.query(
      `UPDATE compute_cloud_volume_repair_probe_alerts
          SET state='delivered', message_id=$3, closed_at=NOW(),
              last_error=$4
        WHERE actor_key=$1 AND day=$2`,
      [actor_key, day, message_id, role === "unknown" ? "role unknown" : null],
    );
    await client.query("COMMIT");
    return message_id;
  } catch (err) {
    await client.query("ROLLBACK").catch((rollbackErr) => {
      broken = rollbackErr;
    });
    throw err;
  } finally {
    client.release(broken);
  }
}

// ---------- the sweep ----------

/** The sweep: batches still pending in this process, then summaries of
 * windows that ended without a later refusal (each with its counter
 * reset, in one transaction per 500: exactly once), pending probing
 * alerts, then retention. Returns how many summaries were written. */
export async function flushRepairRefusalSummaries(): Promise<number> {
  // (bounded: a database that doesn't answer can't hold up the sweep)
  await withinBound(flushAllActors(), REFUSAL_AUDIT_WAIT_MS);
  let written = 0;
  for (let i = 0; i < SWEEP_BATCHES; i++) {
    const n = await summarizeEndedWindows();
    written += n;
    if (n < BATCH) break;
  }
  await deliverProbingAlerts().catch((err) =>
    logger.warn("cloud /home repair probing alerts not delivered yet", {
      err: `${err}`.slice(0, 200),
    }),
  );
  await pruneRepairRefusalCounters();
  return written;
}

async function summarizeEndedWindows(): Promise<number> {
  await acquireWrite();
  try {
    const client = await getPool().connect();
    let broken: Error | undefined;
    try {
      await client.query("BEGIN");
      const { rows } = await client.query(
        `SELECT actor_key, code, window_start, suppressed_count, samples,
                overflow, flush_retried
           FROM compute_cloud_volume_repair_refusal_counters
          WHERE suppressed_count > 0
            AND window_start + ($1::bigint * interval '1 millisecond') <= NOW()
          ORDER BY window_start
          LIMIT $2
          FOR UPDATE SKIP LOCKED`,
        [windowMs, BATCH],
      );
      for (const row of rows) {
        await writeSummary(client, row);
        // (counted out: the next refusal for this key starts a new window)
        await client.query(
          `UPDATE compute_cloud_volume_repair_refusal_counters
              SET suppressed_count=0, samples='[]'::jsonb, overflow=false,
                  flush_retried=false, closed=true
            WHERE actor_key=$1 AND code=$2`,
          [row.actor_key, row.code],
        );
      }
      await client.query("COMMIT");
      return rows.length;
    } catch (err) {
      await client.query("ROLLBACK").catch((rollbackErr) => {
        broken = rollbackErr;
      });
      throw err;
    } finally {
      client.release(broken);
    }
  } finally {
    releaseWrite();
  }
}

/** prune time per sweep, per kind of row */
export const PRUNE_BUDGET_MS = 2_000;

/** A bounded delete (its own LIMIT), repeated while chunks come back full,
 * within PRUNE_BUDGET_MS. */
async function pruneChunks(sql: string, params: unknown[]): Promise<void> {
  const until = Date.now() + PRUNE_BUDGET_MS;
  do {
    const { rowCount } = await getPool().query(sql, params);
    if ((rowCount ?? 0) < BATCH) return;
  } while (Date.now() < until);
}

/** Bounded deletes: idle refusal counters (nothing owed) 24 hours after
 * their window; hourly probe counts, batch receipts and closed claims after
 * 48 hours. A counter owing a summary and a pending claim stay. Rows being
 * written are skipped (SKIP LOCKED) and left for the next pass. */
export async function pruneRepairRefusalCounters(): Promise<void> {
  const { rows: expired } = await getPool().query(
    `UPDATE compute_cloud_volume_repair_probe_alerts
        SET state='expired', closed_at=NOW()
      WHERE (actor_key, day) IN (
        SELECT actor_key, day FROM compute_cloud_volume_repair_probe_alerts
         WHERE state='pending'
           AND created < NOW() - ($1::int * interval '1 day')
         LIMIT $2 FOR UPDATE SKIP LOCKED)
      RETURNING actor_key, day, attempts, last_error`,
    [PROBE_CLAIM_EXPIRE_DAYS, BATCH],
  );
  for (const row of expired) {
    logger.error("cloud /home repair probing alert never delivered (expired)", {
      actor_key: row.actor_key,
      day: row.day,
      attempts: row.attempts,
      last_error: row.last_error,
    });
  }
  await pruneChunks(
    `DELETE FROM compute_cloud_volume_repair_refusal_counters
      WHERE (actor_key, code) IN (
        SELECT actor_key, code FROM compute_cloud_volume_repair_refusal_counters
         WHERE suppressed_count = 0
           AND window_start < NOW() - ($1::int * interval '1 hour')
         LIMIT $2 FOR UPDATE SKIP LOCKED)`,
    [REFUSAL_COUNTER_RETENTION_HOURS, BATCH],
  );
  await pruneChunks(
    `DELETE FROM compute_cloud_volume_repair_probe_counters
      WHERE (actor_key, hour_start) IN (
        SELECT actor_key, hour_start FROM compute_cloud_volume_repair_probe_counters
         WHERE hour_start < (NOW() AT TIME ZONE 'UTC') - ($1::int * interval '1 hour')
         LIMIT $2 FOR UPDATE SKIP LOCKED)`,
    [PROBE_COUNTER_RETENTION_HOURS, BATCH],
  );
  await pruneChunks(
    `DELETE FROM compute_cloud_volume_repair_probe_alerts
      WHERE (actor_key, day) IN (
        SELECT actor_key, day FROM compute_cloud_volume_repair_probe_alerts
         WHERE state <> 'pending'
           AND closed_at < NOW() - ($1::int * interval '1 hour')
         LIMIT $2 FOR UPDATE SKIP LOCKED)`,
    [PROBE_CLAIM_RETENTION_HOURS, BATCH],
  );
  await pruneChunks(
    `DELETE FROM compute_cloud_volume_repair_refusal_receipts
      WHERE batch_id IN (
        SELECT batch_id FROM compute_cloud_volume_repair_refusal_receipts
         WHERE created < NOW() - ($1::int * interval '1 hour')
         LIMIT $2 FOR UPDATE SKIP LOCKED)`,
    [RECEIPT_RETENTION_HOURS, BATCH],
  );
  // (receipts are the most numerous: one per committed batch)
  const { rows: overdue } = await getPool().query(
    `SELECT MIN(created) AS oldest, COUNT(*)::int AS n
       FROM compute_cloud_volume_repair_refusal_receipts
      WHERE created < NOW() - ($1::int * interval '1 hour')`,
    [RECEIPT_RETENTION_HOURS],
  );
  if (overdue[0]?.n > 0) {
    logger.warn("cloud /home repair refusal receipts overdue for pruning", {
      oldest: overdue[0].oldest,
      count: overdue[0].n,
    });
  }
}
