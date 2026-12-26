import type { AcpChatContext } from "@cocalc/conat/ai/acp/types";
import { ensureAcpTableMigrated, getAcpDatabase } from "./acp-database";

import { installThreadSuccessorFence } from "./acp-thread-successors";

const TABLE = "acp_turns";

export type AcpTurnLeaseState = "running" | "completed" | "error" | "aborted";

export interface AcpTurnLeaseKey {
  project_id: string;
  path: string;
  message_date: string;
}

export interface AcpTurnLeaseRow extends AcpTurnLeaseKey {
  message_id?: string | null;
  thread_id?: string | null;
  sender_id?: string | null;
  approver_account_id?: string | null;
  session_id?: string | null;
  state: AcpTurnLeaseState;
  owner_instance_id: string;
  pid?: number | null;
  started_at: number;
  heartbeat_at: number;
  ended_at?: number | null;
  reason?: string | null;
}

function init(): void {
  const db = getAcpDatabase();
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${TABLE} (
      project_id TEXT NOT NULL,
      path TEXT NOT NULL,
      message_date TEXT NOT NULL,
      message_id TEXT,
      thread_id TEXT,
      sender_id TEXT,
      approver_account_id TEXT,
      session_id TEXT,
      state TEXT NOT NULL,
      owner_instance_id TEXT NOT NULL,
      pid INTEGER,
      started_at INTEGER NOT NULL,
      heartbeat_at INTEGER NOT NULL,
      ended_at INTEGER,
      reason TEXT,
      PRIMARY KEY (project_id, path, message_date)
    )
  `);
  db.exec(
    `CREATE INDEX IF NOT EXISTS acp_turns_state_heartbeat_idx ON ${TABLE}(state, heartbeat_at)`,
  );
  db.exec(
    `CREATE INDEX IF NOT EXISTS acp_turns_owner_state_idx ON ${TABLE}(owner_instance_id, state)`,
  );
  db.exec(
    `CREATE INDEX IF NOT EXISTS acp_turns_state_ended_idx ON ${TABLE}(state, ended_at)`,
  );
  const columns = db.prepare(`PRAGMA table_info(${TABLE})`).all() as Array<{
    name: string;
  }>;
  const hasColumn = (name: string): boolean =>
    columns.some((x) => x?.name === name);
  if (!hasColumn("message_id")) {
    db.exec(`ALTER TABLE ${TABLE} ADD COLUMN message_id TEXT`);
  }
  if (!hasColumn("thread_id")) {
    db.exec(`ALTER TABLE ${TABLE} ADD COLUMN thread_id TEXT`);
  }
  if (!hasColumn("approver_account_id")) {
    db.exec(`ALTER TABLE ${TABLE} ADD COLUMN approver_account_id TEXT`);
  }
  ensureAcpTableMigrated(TABLE);
  installThreadSuccessorFence(TABLE);
  installTurnStartSequence(db);
}

/**
 * A per-thread count of turn starts, bumped by triggers whenever a lease row
 * is inserted or (re)started, whichever code path writes it. Unlike the
 * started_at times it never repeats: it does not depend on the clock.
 */
function installTurnStartSequence(db: ReturnType<typeof getAcpDatabase>) {
  db.exec(`CREATE TABLE IF NOT EXISTS acp_thread_turn_starts (
      project_id TEXT NOT NULL,
      path TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      PRIMARY KEY (project_id, path, thread_id)
    )`);
  const bump = `INSERT INTO acp_thread_turn_starts (project_id, path, thread_id, seq)
      VALUES (NEW.project_id, NEW.path, NEW.thread_id, 1)
      ON CONFLICT(project_id, path, thread_id) DO UPDATE SET seq = seq + 1;`;
  db.exec(`CREATE TRIGGER IF NOT EXISTS ${TABLE}_start_seq_insert
      AFTER INSERT ON ${TABLE} WHEN NEW.thread_id IS NOT NULL
      BEGIN ${bump} END`);
  db.exec(`CREATE TRIGGER IF NOT EXISTS ${TABLE}_start_seq_update
      AFTER UPDATE OF started_at ON ${TABLE} WHEN NEW.thread_id IS NOT NULL
      BEGIN ${bump} END`);
}

let initialized = false;

function ensureInit(): void {
  if (!initialized) {
    init();
    initialized = true;
  }
}

// For tables that extend acp_turns (the turn ledger): make sure it exists.
export function ensureAcpTurnsSchema(): void {
  ensureInit();
}

function keyFromContext(context: AcpChatContext): AcpTurnLeaseKey {
  return {
    project_id: context.project_id,
    path: context.path,
    message_date: context.message_date,
  };
}

export function startAcpTurnLease({
  context,
  owner_instance_id,
  pid,
  session_id,
  approver_account_id,
}: {
  context: AcpChatContext;
  owner_instance_id: string;
  pid: number;
  session_id?: string;
  approver_account_id: string;
}): void {
  ensureInit();
  const db = getAcpDatabase();
  const key = keyFromContext(context);
  const now = Date.now();
  db.prepare(
    `INSERT INTO ${TABLE}
      (project_id, path, message_date, message_id, thread_id, sender_id, approver_account_id, session_id, state, owner_instance_id, pid, started_at, heartbeat_at, ended_at, reason)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?, NULL, NULL)
      ON CONFLICT(project_id, path, message_date) DO UPDATE SET
        message_id = COALESCE(excluded.message_id, ${TABLE}.message_id),
        thread_id = COALESCE(excluded.thread_id, ${TABLE}.thread_id),
        sender_id = excluded.sender_id,
        approver_account_id = excluded.approver_account_id,
        session_id = COALESCE(excluded.session_id, ${TABLE}.session_id),
        state = 'running',
        owner_instance_id = excluded.owner_instance_id,
        pid = excluded.pid,
        started_at = excluded.started_at,
        heartbeat_at = excluded.heartbeat_at,
        ended_at = NULL,
        reason = NULL`,
  ).run(
    key.project_id,
    key.path,
    key.message_date,
    context.message_id ?? null,
    context.thread_id ?? null,
    context.sender_id ?? null,
    approver_account_id,
    session_id ?? null,
    owner_instance_id,
    pid,
    now,
    now,
  );
}

export function heartbeatAcpTurnLease({
  key,
  owner_instance_id,
  pid,
  session_id,
}: {
  key: AcpTurnLeaseKey;
  owner_instance_id: string;
  pid: number;
  session_id?: string;
}): void {
  ensureInit();
  const db = getAcpDatabase();
  db.prepare(
    `UPDATE ${TABLE}
      SET heartbeat_at = ?,
          pid = ?,
          session_id = COALESCE(?, session_id)
      WHERE project_id = ?
        AND path = ?
        AND message_date = ?
        AND owner_instance_id = ?
        AND state = 'running'`,
  ).run(
    Date.now(),
    pid,
    session_id ?? null,
    key.project_id,
    key.path,
    key.message_date,
    owner_instance_id,
  );
}

export function updateAcpTurnLeaseSessionId({
  key,
  session_id,
}: {
  key: AcpTurnLeaseKey;
  session_id: string;
}): void {
  if (!session_id) return;
  ensureInit();
  const db = getAcpDatabase();
  db.prepare(
    `UPDATE ${TABLE}
      SET session_id = ?
      WHERE project_id = ?
        AND path = ?
        AND message_date = ?`,
  ).run(session_id, key.project_id, key.path, key.message_date);
}

export function finalizeAcpTurnLease({
  key,
  state,
  reason,
  owner_instance_id,
}: {
  key: AcpTurnLeaseKey;
  state: Exclude<AcpTurnLeaseState, "running">;
  reason?: string;
  owner_instance_id: string;
}): void {
  ensureInit();
  const db = getAcpDatabase();
  const now = Date.now();
  db.prepare(
    `UPDATE ${TABLE}
      SET state = ?,
          reason = COALESCE(?, reason),
          heartbeat_at = ?,
          ended_at = ?
      WHERE project_id = ?
        AND path = ?
        AND message_date = ?
        AND owner_instance_id = ?
        AND state = 'running'`,
  ).run(
    state,
    reason ?? null,
    now,
    now,
    key.project_id,
    key.path,
    key.message_date,
    owner_instance_id,
  );
}

export function fenceAcpTurnLeasesForProject({
  project_id,
  reason,
}: {
  project_id: string;
  reason: string;
}): number {
  ensureInit();
  const now = Date.now();
  return getAcpDatabase()
    .prepare(
      `UPDATE ${TABLE}
       SET state = 'aborted',
           reason = ?,
           heartbeat_at = ?,
           ended_at = ?
       WHERE project_id = ? AND state = 'running'`,
    )
    .run(reason, now, now, project_id).changes;
}

function selectLeaseByWhere(where: string): string {
  return `SELECT
      project_id,
      path,
      message_date,
      message_id,
      thread_id,
      sender_id,
      approver_account_id,
      session_id,
      state,
      owner_instance_id,
      pid,
      started_at,
      heartbeat_at,
      ended_at,
      reason
    FROM ${TABLE}
    ${where}`;
}

export function listRunningAcpTurnLeases({
  exclude_owner_instance_id,
}: {
  exclude_owner_instance_id?: string;
} = {}): AcpTurnLeaseRow[] {
  ensureInit();
  const db = getAcpDatabase();
  let query = selectLeaseByWhere("WHERE state = 'running'");
  const params: any[] = [];
  if (exclude_owner_instance_id) {
    query += ` AND owner_instance_id != ?`;
    params.push(exclude_owner_instance_id);
  }
  query += " ORDER BY heartbeat_at ASC";
  return db.prepare(query).all(...params) as AcpTurnLeaseRow[];
}

/**
 * A mark that changes whenever a turn of the thread starts, including one
 * that started and ended between two reads: its turn-start sequence.
 */
export function acpThreadTurnStartMark({
  project_id,
  path,
  thread_id,
}: {
  project_id: string;
  path: string;
  thread_id: string;
}): string {
  ensureInit();
  const row = getAcpDatabase()
    .prepare(
      `SELECT seq FROM acp_thread_turn_starts
       WHERE project_id = ? AND path = ? AND thread_id = ?`,
    )
    .get(project_id, path, thread_id) as { seq?: number } | undefined;
  return `${row?.seq ?? 0}`;
}

export function countRunningAcpTurnLeasesForWorker(
  owner_instance_id: string,
): number {
  ensureInit();
  const ownerId = `${owner_instance_id ?? ""}`.trim();
  if (!ownerId) return 0;
  const row = getAcpDatabase()
    .prepare(
      `SELECT COUNT(*) AS count
       FROM ${TABLE}
       WHERE state = 'running'
         AND owner_instance_id = ?`,
    )
    .get(ownerId) as { count?: number } | undefined;
  return Number(row?.count ?? 0) || 0;
}

/**
 * The leases a project-host reads to protect projects with a running agent
 * turn: running leases whose heartbeat is in [heartbeat_since, now], and,
 * when ended_after is given, leases that ended in (ended_after, now], oldest
 * first and at most ended_limit of them (ended_truncated says the limit was
 * reached, so the caller advances its cursor only to the last row).
 */
export function listAcpTurnLeasesForProtection({
  now,
  heartbeat_since,
  ended_after,
  ended_limit = 5_000,
}: {
  now: number;
  heartbeat_since: number;
  ended_after?: number;
  ended_limit?: number;
}): {
  running: AcpTurnLeaseRow[];
  ended: AcpTurnLeaseRow[];
  ended_truncated: boolean;
} {
  ensureInit();
  const db = getAcpDatabase();
  const running = db
    .prepare(
      selectLeaseByWhere(
        `WHERE state = 'running'
           AND heartbeat_at >= ?
           AND heartbeat_at <= ?`,
      ),
    )
    .all(heartbeat_since, now) as AcpTurnLeaseRow[];
  if (ended_after == null) {
    return { running, ended: [], ended_truncated: false };
  }
  const limit = Math.max(1, Math.floor(ended_limit));
  const ended = db
    .prepare(
      selectLeaseByWhere(
        `WHERE state IN ('completed', 'error', 'aborted')
           AND ended_at IS NOT NULL
           AND ended_at > ?
           AND ended_at <= ?
         ORDER BY ended_at ASC
         LIMIT ?`,
      ),
    )
    .all(ended_after, now, limit) as AcpTurnLeaseRow[];
  return { running, ended, ended_truncated: ended.length >= limit };
}

export function listRecentTerminalAcpTurnLeases({
  sinceMs,
  limit,
}: {
  sinceMs: number;
  limit: number;
}): AcpTurnLeaseRow[] {
  ensureInit();
  const db = getAcpDatabase();
  const cutoff = Date.now() - Math.max(0, sinceMs);
  return db
    .prepare(
      selectLeaseByWhere(
        `WHERE state IN ('completed', 'error', 'aborted')
           AND ended_at IS NOT NULL
           AND ended_at >= ?
         ORDER BY ended_at DESC
         LIMIT ?`,
      ),
    )
    .all(cutoff, Math.max(1, Math.floor(limit))) as AcpTurnLeaseRow[];
}

/** The latest lease of the turn that wrote this message. */
export function getAcpTurnLeaseByMessageId({
  project_id,
  path,
  message_id,
}: {
  project_id: string;
  path: string;
  message_id: string;
}): AcpTurnLeaseRow | undefined {
  ensureInit();
  return getAcpDatabase()
    .prepare(
      selectLeaseByWhere(
        "WHERE project_id = ? AND path = ? AND message_id = ? ORDER BY started_at DESC LIMIT 1",
      ),
    )
    .get(project_id, path, message_id) as AcpTurnLeaseRow | undefined;
}

export function getAcpTurnLease(
  key: AcpTurnLeaseKey,
): AcpTurnLeaseRow | undefined {
  ensureInit();
  const db = getAcpDatabase();
  return db
    .prepare(
      selectLeaseByWhere(
        "WHERE project_id = ? AND path = ? AND message_date = ?",
      ),
    )
    .get(key.project_id, key.path, key.message_date) as
    | AcpTurnLeaseRow
    | undefined;
}

export function verifyActiveAcpConnectorTurn({
  key,
  account_id,
  message_id,
  thread_id,
  now = Date.now(),
}: {
  key: AcpTurnLeaseKey;
  account_id: string;
  message_id: string;
  thread_id: string;
  now?: number;
}): AcpTurnLeaseRow {
  const lease = getAcpTurnLease(key);
  if (
    !lease ||
    lease.state !== "running" ||
    lease.approver_account_id !== account_id ||
    lease.message_id !== message_id ||
    lease.thread_id !== thread_id ||
    !lease.owner_instance_id ||
    !Number.isFinite(lease.heartbeat_at) ||
    lease.heartbeat_at > now ||
    now - lease.heartbeat_at > 30_000
  ) {
    throw new Error("active authenticated ACP turn unavailable");
  }
  return lease;
}
