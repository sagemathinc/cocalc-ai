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
// - Shutdown: SIGTERM or SIGINT flushes what is pending, for at most the
//   same 5 seconds. Counts are exact unless the hub dies while the
//   database is refusing writes; then each lost count is logged (ids and
//   counts only).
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
//   summary and a pending claim are never pruned.

import getLogger from "@cocalc/backend/logger";
import getPool from "@cocalc/database/pool";
import type { PoolClient } from "@cocalc/database/pool";
import isAdmin from "@cocalc/server/accounts/is-admin";
import adminAlert from "@cocalc/server/messages/admin-alert";
import { afterMessageCommitted } from "@cocalc/server/messages/send";
import { isValidUUID } from "@cocalc/util/misc";
import { randomUUID } from "node:crypto";

const logger = getLogger("server:compute:cloud-home:repair-refusals");

export const REFUSAL_WINDOW_MS = 60_000;
export const MAX_SAMPLES = 10;
export const PROBING_THRESHOLD = 50;
export const MORE_THAN_10 = "more than 10";
export const REFUSAL_COUNTER_RETENTION_HOURS = 24;
export const PROBE_COUNTER_RETENTION_HOURS = 48;
export const PROBE_CLAIM_RETENTION_HOURS = 48;
export const RECEIPT_RETENTION_HOURS = 48;
/** how long a refusal waits for its audit write; also the shutdown flush */
export const REFUSAL_AUDIT_WAIT_MS = 5_000;
/** counting transactions at a time, per process */
export const MAX_CONCURRENT_WRITES = 2;
/** a batch still failing after this is dropped (logged): its receipt may
 * be pruned after RECEIPT_RETENTION_HOURS */
const MAX_BATCH_AGE_MS = 24 * 60 * 60 * 1000;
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
}

async function writeSummary(db: Db, row: CounterRow): Promise<void> {
  await auditRow(db, "cloud_home_repair_refused_summary", {
    actor_account_id: row.actor_key === "invalid" ? null : row.actor_key,
    code: row.code,
    window_start: new Date(row.window_start).toISOString(),
    window_end: new Date(
      new Date(row.window_start).valueOf() + REFUSAL_WINDOW_MS,
    ).toISOString(),
    suppressed_count: Number(row.suppressed_count),
    distinct_targets_capped: distinctTargetsCapped(
      row.samples ?? [],
      !!row.overflow,
    ),
    samples: row.samples ?? [],
    ...(row.flush_retried ? { flush_retried: true } : {}),
  });
}

// ---------- group commit, per actor ----------

/** refusals of one code not yet written */
interface CodeBatch extends Sampled {
  count: number;
  /** the full row of its first refusal (written if it opens a window) */
  full: Record<string, unknown>;
}

interface ActorBatch {
  /** the same on every retry: its receipt tells whether it committed */
  id: string;
  /** when it arrived (for a lost batch's log line) */
  first: Date;
  /** the database time of its first write attempt: its windows and hour,
   * kept across retries */
  at?: Date;
  attempts: number;
  codes: Map<string, CodeBatch>;
  probe: Sampled & { count: number };
  waiters: Array<() => void>;
}

interface ActorState {
  /** never attempted: new refusals join it */
  open?: ActorBatch;
  /** attempted, outcome unknown: retried as it is, nothing joins it */
  uncertain?: ActorBatch;
  /** being written now */
  writing?: ActorBatch;
  flushing?: Promise<void>;
}

const actors = new Map<string, ActorState>();

function newBatch(): ActorBatch {
  return {
    id: randomUUID(),
    first: new Date(),
    attempts: 0,
    codes: new Map(),
    probe: { count: 0, samples: [], overflow: false },
    waiters: [],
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
  const state = actors.get(key) ?? {};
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
  const done = new Promise<void>((resolve) => {
    batch.waiters.push(resolve);
    timer = setTimeout(resolve, REFUSAL_AUDIT_WAIT_MS);
  });
  startFlush(key);
  await done;
  clearTimeout(timer);
}

function startFlush(key: string): Promise<void> {
  const state = actors.get(key);
  if (!state) return Promise.resolve();
  state.flushing ??= flushActor(key, state).finally(() => {
    state.flushing = undefined;
    if (!state.open && !state.uncertain) actors.delete(key);
  });
  return state.flushing;
}

function resolveWaiters(batch?: ActorBatch) {
  for (const resolve of batch?.waiters.splice(0) ?? []) resolve();
}

/** One writer per actor: the uncertain batch (if any) first, then what is
 * open, until nothing is, or a write fails. */
async function flushActor(key: string, state: ActorState): Promise<void> {
  for (;;) {
    const batch = state.uncertain ?? state.open;
    if (!batch) return;
    if (batch === state.open) state.open = undefined;
    if (
      batch.attempts > 0 &&
      Date.now() - batch.first.valueOf() > MAX_BATCH_AGE_MS
    ) {
      // (its receipt may be gone: it isn't retried any longer)
      logLostBatch(key, batch, "kept failing");
      state.uncertain = undefined;
      continue;
    }
    let alertDue = false;
    state.writing = batch;
    try {
      alertDue = await writeBatch(key, batch);
    } catch (err) {
      state.writing = undefined;
      batch.attempts += 1;
      state.uncertain = batch;
      logger.error("cloud /home repair refusals not audited yet (retried)", {
        actor_key: key,
        batch_id: batch.id,
        attempts: batch.attempts,
        err: `${err}`.slice(0, 200),
      });
      // (no loop on a failure: retried with the actor's next refusal, or
      //  by the sweep; nobody waits for it)
      resolveWaiters(batch);
      resolveWaiters(state.open);
      return;
    }
    state.writing = undefined;
    state.uncertain = undefined;
    resolveWaiters(batch);
    if (alertDue) {
      void deliverProbingAlerts().catch((err) =>
        logger.warn("cloud /home repair probing alert not delivered yet", {
          err: `${err}`.slice(0, 200),
        }),
      );
    }
  }
}

function logLostBatch(key: string, batch: ActorBatch, why: string) {
  for (const [code, b] of batch.codes) {
    logger.error("cloud /home repair refusals lost (not audited)", {
      why,
      actor_key: key,
      code,
      window_start: (batch.at ?? batch.first).toISOString(),
      count: b.count,
      distinct_targets_capped: distinctTargetsCapped(b.samples, b.overflow),
    });
  }
}

/** The batch's receipt, counters, audit rows and probing claim, in one
 * transaction. Returns whether this write claimed a probing alert. */
async function writeBatch(key: string, batch: ActorBatch): Promise<boolean> {
  await acquireWrite();
  try {
    const client = await getPool().connect();
    let broken: Error | undefined;
    try {
      await client.query("BEGIN");
      if (!batch.at) {
        const { rows } = await client.query("SELECT NOW() AS at");
        batch.at = rows[0].at as Date;
      }
      const at = batch.at;
      // (a retry of a batch that committed after all: done)
      const { rows: receipt } = await client.query(
        `INSERT INTO compute_cloud_volume_repair_refusal_receipts
           (batch_id, actor_key, created)
         VALUES ($1, $2, NOW())
         ON CONFLICT (batch_id) DO NOTHING RETURNING batch_id`,
        [batch.id, key],
      );
      if (!receipt.length) {
        await client.query("ROLLBACK");
        return false;
      }
      const retried = batch.attempts > 0;
      for (const [code, b] of batch.codes) {
        await writeCode(client, key, code, b, at, retried);
      }
      const alertDue = await writeProbe(client, key, batch, at);
      await client.query("COMMIT");
      return alertDue;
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
        flush_retried)
     VALUES ($1, $2, 'epoch', 0, '[]'::jsonb, false, false)
     ON CONFLICT (actor_key, code) DO UPDATE SET actor_key=EXCLUDED.actor_key
     RETURNING actor_key, code, window_start, suppressed_count, samples,
               overflow, flush_retried,
               window_start + ($3::bigint * interval '1 millisecond') <= $4::timestamptz AS rolled,
               window_start > $4::timestamptz AS later`,
    [key, code, REFUSAL_WINDOW_MS, at],
  );
  const row = rows[0];
  if (row.later) {
    // (a retry, after another hub opened a later window: these refusals
    //  are summarized on their own, with their time)
    await writeSummary(client, {
      actor_key: key,
      code,
      window_start: at,
      suppressed_count: b.count,
      samples: b.samples,
      overflow: b.overflow,
      flush_retried: true,
    });
    return;
  }
  if (row.rolled) {
    if (Number(row.suppressed_count) > 0) await writeSummary(client, row);
    // (a new window: its first refusal in full, the rest counted)
    await auditRow(
      client,
      "cloud_home_repair_refused",
      retried ? { ...b.full, flush_retried: true } : b.full,
    );
    await client.query(
      `UPDATE compute_cloud_volume_repair_refusal_counters
          SET window_start=$3, suppressed_count=$4, samples=$5::jsonb,
              overflow=$6, flush_retried=$7
        WHERE actor_key=$1 AND code=$2`,
      [
        key,
        code,
        at,
        b.count - 1,
        JSON.stringify(b.samples),
        b.overflow,
        retried && b.count > 1,
      ],
    );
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
    [key, code, b.count, JSON.stringify(next.samples), next.overflow, retried],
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
  // (not in tests: they call flushRepairRefusalsOnShutdown directly)
  if (shutdownInstalled || process.env.JEST_WORKER_ID) return;
  shutdownInstalled = true;
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => {
      // (another handler for this signal owns the exit; alone, so do we)
      const alone = process.listenerCount(signal) === 0;
      void flushRepairRefusalsOnShutdown().finally(() => {
        if (alone) process.exit(signal === "SIGINT" ? 130 : 0);
      });
    });
  }
}

/** Write what is pending, for at most REFUSAL_AUDIT_WAIT_MS (never longer,
 * also with the database down); what is still pending then is logged as
 * lost. */
export async function flushRepairRefusalsOnShutdown(
  timeoutMs = REFUSAL_AUDIT_WAIT_MS,
): Promise<void> {
  await withinBound(flushAllActors(), timeoutMs);
  for (const [key, state] of actors) {
    if (state.writing) logLostBatch(key, state.writing, "shutdown");
    if (state.uncertain) logLostBatch(key, state.uncertain, "shutdown");
    if (state.open) logLostBatch(key, state.open, "shutdown");
  }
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
        [REFUSAL_WINDOW_MS, BATCH],
      );
      for (const row of rows) {
        await writeSummary(client, row);
        // (counted out: the next refusal for this key starts a new window)
        await client.query(
          `UPDATE compute_cloud_volume_repair_refusal_counters
              SET suppressed_count=0, samples='[]'::jsonb, overflow=false,
                  flush_retried=false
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

/** Bounded deletes: idle refusal counters (nothing owed) 24 hours after
 * their window; hourly probe counts, batch receipts and closed claims after
 * 48 hours. A counter owing a summary and a pending claim stay. Rows being
 * written are skipped (SKIP LOCKED) and left for the next pass. */
export async function pruneRepairRefusalCounters(): Promise<void> {
  await getPool().query(
    `DELETE FROM compute_cloud_volume_repair_refusal_counters
      WHERE (actor_key, code) IN (
        SELECT actor_key, code FROM compute_cloud_volume_repair_refusal_counters
         WHERE suppressed_count = 0
           AND window_start < NOW() - ($1::int * interval '1 hour')
         LIMIT $2 FOR UPDATE SKIP LOCKED)`,
    [REFUSAL_COUNTER_RETENTION_HOURS, BATCH],
  );
  await getPool().query(
    `DELETE FROM compute_cloud_volume_repair_probe_counters
      WHERE (actor_key, hour_start) IN (
        SELECT actor_key, hour_start FROM compute_cloud_volume_repair_probe_counters
         WHERE hour_start < NOW() - ($1::int * interval '1 hour')
         LIMIT $2 FOR UPDATE SKIP LOCKED)`,
    [PROBE_COUNTER_RETENTION_HOURS, BATCH],
  );
  await getPool().query(
    `DELETE FROM compute_cloud_volume_repair_probe_alerts
      WHERE (actor_key, day) IN (
        SELECT actor_key, day FROM compute_cloud_volume_repair_probe_alerts
         WHERE state <> 'pending'
           AND closed_at < NOW() - ($1::int * interval '1 hour')
         LIMIT $2 FOR UPDATE SKIP LOCKED)`,
    [PROBE_CLAIM_RETENTION_HOURS, BATCH],
  );
  await getPool().query(
    `DELETE FROM compute_cloud_volume_repair_refusal_receipts
      WHERE batch_id IN (
        SELECT batch_id FROM compute_cloud_volume_repair_refusal_receipts
         WHERE created < NOW() - ($1::int * interval '1 hour')
         LIMIT $2 FOR UPDATE SKIP LOCKED)`,
    [RECEIPT_RETENTION_HOURS, BATCH],
  );
}
