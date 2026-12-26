import type { AcpJobRequest, AcpChatContext } from "@cocalc/conat/ai/acp/types";
import type { AiSessionState } from "@cocalc/conat/hub/api/ai-sessions";
import { ensureAcpTableMigrated, getAcpDatabase } from "./acp-database";
import getLogger from "@cocalc/backend/logger";

const TABLE = "acp_sessions";
const logger = getLogger("lite:acp-session-publication");
const PUBLICATION_RETRY_MS = 10_000;

export type AcpSessionState = AiSessionState;

export interface AcpSessionRow {
  session_key: string;
  session_id?: string | null;
  op_id?: string | null;
  project_id: string;
  account_id?: string | null;
  approver_account_id?: string | null;
  host_id?: string | null;
  path?: string | null;
  thread_id?: string | null;
  message_id?: string | null;
  parent_message_id?: string | null;
  state: AcpSessionState;
  terminal: 0 | 1;
  payment_source_kind: string;
  payment_source_id?: string | null;
  payment_source_label?: string | null;
  payment_source_owner_account_id?: string | null;
  site_funded_reservation_id?: string | null;
  model?: string | null;
  agent_kind: string;
  run_kind?: string | null;
  title?: string | null;
  prompt_snippet?: string | null;
  queued_at?: number | null;
  started_at?: number | null;
  updated_at: number;
  last_heartbeat_at?: number | null;
  finished_at?: number | null;
  error?: string | null;
  metadata_json?: string | null;
  publication_revision?: number;
}

export interface UpsertAcpSessionOptions {
  session_id?: string | null;
  op_id?: string | null;
  project_id: string;
  account_id?: string | null;
  approver_account_id?: string | null;
  host_id?: string | null;
  path?: string | null;
  thread_id?: string | null;
  message_id?: string | null;
  parent_message_id?: string | null;
  state: AcpSessionState;
  payment_source_kind?: string | null;
  payment_source_id?: string | null;
  payment_source_label?: string | null;
  payment_source_owner_account_id?: string | null;
  site_funded_reservation_id?: string | null;
  model?: string | null;
  agent_kind?: string | null;
  run_kind?: string | null;
  title?: string | null;
  prompt_snippet?: string | null;
  queued_at?: number | null;
  started_at?: number | null;
  last_heartbeat_at?: number | null;
  finished_at?: number | null;
  error?: string | null;
  metadata?: Record<string, unknown> | null;
}

export interface AcpSessionJobMirrorRow {
  op_id: string;
  project_id: string;
  account_id?: string | null;
  path: string;
  thread_id: string;
  user_message_id: string;
  assistant_message_id: string;
  session_id?: string | null;
  state:
    | "queued"
    | "running"
    | "completed"
    | "error"
    | "canceled"
    | "interrupted";
  request_json: string;
  error?: string | null;
  created_at: number;
  started_at?: number | null;
  updated_at: number;
  finished_at?: number | null;
}

export type AcpSessionPublisher = (row: AcpSessionRow) => void | Promise<void>;

const TERMINAL_STATES = new Set<AcpSessionState>([
  "completed",
  "failed",
  "interrupted",
  "canceled",
  "host_stopped",
]);

// The other states, for reads of the active sessions by index (on state): the
// table has a row for every turn there ever was. Complete, by its type.
const ACTIVE_STATES = Object.keys({
  queued: 1,
  running: 1,
  interrupting: 1,
  possibly_active: 1,
  orphaned: 1,
  unknown: 1,
} satisfies Record<
  Exclude<
    AcpSessionState,
    "completed" | "failed" | "interrupted" | "canceled" | "host_stopped"
  >,
  1
>);
const ACTIVE = `terminal=0 AND state IN (${ACTIVE_STATES.map((x) => `'${x}'`).join(",")})`;

function init(): void {
  const db = getAcpDatabase();
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${TABLE} (
      session_key TEXT PRIMARY KEY,
      session_id TEXT,
      op_id TEXT,
      project_id TEXT NOT NULL,
      account_id TEXT,
      approver_account_id TEXT,
      host_id TEXT,
      path TEXT,
      thread_id TEXT,
      message_id TEXT,
      parent_message_id TEXT,
      state TEXT NOT NULL,
      terminal INTEGER NOT NULL DEFAULT 0,
      payment_source_kind TEXT NOT NULL DEFAULT 'unknown',
      payment_source_id TEXT,
      payment_source_label TEXT,
      payment_source_owner_account_id TEXT,
      site_funded_reservation_id TEXT,
      model TEXT,
      agent_kind TEXT NOT NULL DEFAULT 'codex',
      run_kind TEXT,
      title TEXT,
      prompt_snippet TEXT,
      queued_at INTEGER,
      started_at INTEGER,
      updated_at INTEGER NOT NULL,
      last_heartbeat_at INTEGER,
      finished_at INTEGER,
      error TEXT,
      metadata_json TEXT
    )
  `);
  const columns = new Set(
    (
      db.prepare(`PRAGMA table_info(${TABLE})`).all() as Array<{
        name?: string;
      }>
    ).map(({ name }) => `${name ?? ""}`),
  );
  if (!columns.has("site_funded_reservation_id")) {
    db.exec(`ALTER TABLE ${TABLE} ADD COLUMN site_funded_reservation_id TEXT`);
  }
  if (!columns.has("publication_revision")) {
    db.exec(
      `ALTER TABLE ${TABLE} ADD COLUMN publication_revision INTEGER NOT NULL DEFAULT 0`,
    );
  }
  if (!columns.has("publication_pending")) {
    db.exec(
      `ALTER TABLE ${TABLE} ADD COLUMN publication_pending INTEGER NOT NULL DEFAULT 1`,
    );
  }
  if (!columns.has("publication_attempted_at")) {
    db.exec(
      `ALTER TABLE ${TABLE} ADD COLUMN publication_attempted_at INTEGER NOT NULL DEFAULT 0`,
    );
  }
  db.exec(`CREATE INDEX IF NOT EXISTS acp_sessions_pending_publication_idx
    ON ${TABLE}(publication_attempted_at, updated_at) WHERE publication_pending=1`);
  db.exec(
    `CREATE INDEX IF NOT EXISTS acp_sessions_account_state_updated_idx ON ${TABLE}(account_id, terminal, updated_at)`,
  );
  db.exec(
    `CREATE INDEX IF NOT EXISTS acp_sessions_project_updated_idx ON ${TABLE}(project_id, updated_at)`,
  );
  db.exec(
    `CREATE INDEX IF NOT EXISTS acp_sessions_payment_state_updated_idx ON ${TABLE}(payment_source_kind, payment_source_id, terminal, updated_at)`,
  );
  db.exec(
    `CREATE INDEX IF NOT EXISTS acp_sessions_site_funded_reservation_idx ON ${TABLE}(site_funded_reservation_id) WHERE site_funded_reservation_id IS NOT NULL`,
  );
  db.exec(
    `CREATE INDEX IF NOT EXISTS acp_sessions_host_state_updated_idx ON ${TABLE}(host_id, terminal, updated_at)`,
  );
  db.exec(
    `CREATE INDEX IF NOT EXISTS acp_sessions_state_updated_idx ON ${TABLE}(state, updated_at)`,
  );
  db.exec(
    `CREATE UNIQUE INDEX IF NOT EXISTS acp_sessions_op_id_idx ON ${TABLE}(op_id) WHERE op_id IS NOT NULL`,
  );
  db.exec(
    `CREATE INDEX IF NOT EXISTS acp_sessions_session_id_idx ON ${TABLE}(session_id) WHERE session_id IS NOT NULL`,
  );
  ensureAcpTableMigrated(TABLE);
  terminalizeRetiredAutomationSessions(db);
}

/**
 * Scheduled thread automations were retired for agent sensors, and their
 * jobs are deleted (see removeRetiredAutomationJobs). Their sessions end as
 * canceled and are published once more, so none stays active here or
 * centrally. This runs before active sessions are republished on startup, at
 * every start: it reads only the active sessions, by index.
 */
export function terminalizeRetiredAutomationSessions(
  db: ReturnType<typeof getAcpDatabase>,
  now = Date.now(),
): number {
  return Number(
    db
      .prepare(
        `UPDATE ${TABLE} INDEXED BY acp_sessions_state_updated_idx
         SET state='canceled', terminal=1,
           finished_at=COALESCE(finished_at, ?), updated_at=?,
           error=COALESCE(error, 'Scheduled thread automations were retired.'),
           publication_revision=publication_revision+1, publication_pending=1
         WHERE ${ACTIVE} AND (run_kind IN ('automation', 'command')
           OR agent_kind='command'
           OR json_extract(metadata_json, '$.automation_id') IS NOT NULL)`,
      )
      .run(now, now).changes ?? 0,
  );
}

let initialized = false;
let publisher: AcpSessionPublisher | undefined;
let publicationTimer: ReturnType<typeof setInterval> | undefined;
const publishing = new Set<string>();

export function setAcpSessionPublisher(
  nextPublisher: AcpSessionPublisher | undefined,
): void {
  publisher = nextPublisher;
  if (publicationTimer) clearInterval(publicationTimer);
  publicationTimer = undefined;
  if (publisher) {
    publicationTimer = setInterval(() => {
      try {
        publishPendingAcpSessions({ respectRetryDelay: true });
      } catch (err) {
        logger.warn("unable to read pending session publications", {
          err: `${err}`,
        });
      }
    }, PUBLICATION_RETRY_MS);
    publicationTimer.unref?.();
  }
}

function publishAcpSession(
  row: AcpSessionRow | undefined,
  {
    force = false,
    respectRetryDelay = false,
  }: { force?: boolean; respectRetryDelay?: boolean } = {},
): boolean {
  if (!row || !publisher) return false;
  const key = row.session_key;
  if (publishing.has(key)) return false;
  const send = publisher;
  const persisted = row as AcpSessionRow & {
    publication_revision: number;
    publication_pending: number;
    publication_attempted_at: number;
  };
  // The conditional update is a cross-process claim on this outbox revision.
  const revision = Number(persisted.publication_revision);
  const previousAttempt = Number(persisted.publication_attempted_at) || 0;
  const now = Date.now();
  if (!Number.isFinite(revision)) return false;
  if (respectRetryDelay && now - previousAttempt < PUBLICATION_RETRY_MS) {
    return false;
  }
  const claimed = getAcpDatabase()
    .prepare(
      `UPDATE ${TABLE}
       SET publication_attempted_at=?,
           publication_pending=CASE WHEN ?=1 THEN 1 ELSE publication_pending END
       WHERE session_key=?
         AND publication_revision=?
         AND publication_attempted_at=?
         AND (?=1 OR publication_pending=1)`,
    )
    .run(now, force ? 1 : 0, key, revision, previousAttempt, force ? 1 : 0);
  if (claimed.changes !== 1) return false;
  publishing.add(key);
  void (async () => {
    let delivered = false;
    try {
      await send(row);
      if (publisher !== send) return;
      getAcpDatabase()
        .prepare(
          `UPDATE ${TABLE} SET publication_pending=0 WHERE session_key=? AND publication_revision=?`,
        )
        .run(key, revision);
      delivered = true;
    } catch {
      // Keep the durable marker. Retry on the next tick, including terminal
      // records which no longer receive a heartbeat after a failed delivery.
    } finally {
      publishing.delete(key);
      if (delivered && publisher === send) {
        try {
          const pending = getAcpDatabase()
            .prepare(
              `SELECT * FROM ${TABLE} WHERE session_key=? AND publication_pending=1`,
            )
            .get(key) as AcpSessionRow | undefined;
          publishAcpSession(pending);
        } catch (err) {
          logger.warn("unable to read updated session publication", {
            err: `${err}`,
          });
        }
      }
    }
  })();
  return true;
}

export function publishPendingAcpSessions({
  respectRetryDelay = false,
}: { respectRetryDelay?: boolean } = {}): number {
  if (!publisher) return 0;
  ensureInit();
  const retryBefore = Date.now() - PUBLICATION_RETRY_MS;
  const rows = getAcpDatabase()
    .prepare(
      `SELECT * FROM ${TABLE}
       WHERE publication_pending=1
         AND (?=0 OR publication_attempted_at <= ?)
       ORDER BY publication_attempted_at ASC, updated_at ASC
       LIMIT 500`,
    )
    .all(respectRetryDelay ? 1 : 0, retryBefore) as AcpSessionRow[];
  let claimed = 0;
  for (const row of rows) {
    if (publishAcpSession(row, { respectRetryDelay })) claimed += 1;
  }
  return claimed;
}

export function publishActiveAcpSessions({
  limit = 500,
}: {
  limit?: number;
} = {}): number {
  const rows = listAcpSessions({ activeOnly: true, limit });
  let claimed = 0;
  for (const row of rows) {
    if (
      publishAcpSession(row, {
        force: true,
        respectRetryDelay: true,
      })
    ) {
      claimed += 1;
    }
  }
  return claimed;
}

function ensureInit(): void {
  if (!initialized) {
    init();
    initialized = true;
  }
}

function clean(value: unknown): string | null {
  const text = `${value ?? ""}`.trim();
  return text || null;
}

function localProjectHostId(): string | null {
  return (
    clean(process.env.PROJECT_HOST_ID) ??
    clean(process.env.COCALC_PROJECT_HOST_ID)
  );
}

function sessionKey({
  session_id,
  op_id,
  project_id,
  path,
  message_id,
}: {
  session_id?: string | null;
  op_id?: string | null;
  project_id?: string | null;
  path?: string | null;
  message_id?: string | null;
}): string | undefined {
  const opId = clean(op_id);
  if (opId) return `op:${opId}`;
  const sessionId = clean(session_id);
  if (sessionId) return `session:${sessionId}`;
  const projectId = clean(project_id);
  const chatPath = clean(path);
  const messageId = clean(message_id);
  if (projectId && chatPath && messageId) {
    return `message:${projectId}:${chatPath}:${messageId}`;
  }
  return undefined;
}

function terminalFlag(state: AcpSessionState): 0 | 1 {
  return TERMINAL_STATES.has(state) ? 1 : 0;
}

function metadataJson(
  metadata?: Record<string, unknown> | null,
): string | null {
  if (!metadata) return null;
  try {
    return JSON.stringify(metadata);
  } catch {
    return null;
  }
}

function promptSnippet(request: AcpJobRequest): string | null {
  const text = `${request.prompt ?? ""}`.replace(/\s+/g, " ").trim();
  return text ? text.slice(0, 240) : null;
}

function modelFromRequest(request: AcpJobRequest): string | null {
  return clean((request.config as any)?.model);
}

function agentKindFromRequest(request: AcpJobRequest): string {
  return request.runtime?.kind === "acp" ? "acp" : "codex";
}

function sessionStateFromJobState(
  state: AcpSessionJobMirrorRow["state"],
): AcpSessionState {
  if (state === "error") return "failed";
  return state;
}

function decodeJobRequest(row: AcpSessionJobMirrorRow): AcpJobRequest {
  const parsed = JSON.parse(row.request_json ?? "{}") as AcpJobRequest;
  return {
    ...parsed,
    request_kind: parsed.request_kind ?? "codex",
    runtime_env: undefined,
  };
}

export function isTerminalAcpSessionState(state: AcpSessionState): boolean {
  return TERMINAL_STATES.has(state);
}

export function upsertAcpSession(opts: UpsertAcpSessionOptions): AcpSessionRow {
  ensureInit();
  const key = sessionKey(opts);
  if (!key) {
    throw new Error("acp session is missing session_id, op_id, or message_id");
  }
  const db = getAcpDatabase();
  const now = Date.now();
  const state = opts.state;
  const terminal = terminalFlag(state);
  const metadata = metadataJson(opts.metadata);
  db.prepare(
    `INSERT INTO ${TABLE}
      (session_key, session_id, op_id, project_id, account_id, approver_account_id, host_id, path, thread_id, message_id, parent_message_id, state, terminal, payment_source_kind, payment_source_id, payment_source_label, payment_source_owner_account_id, site_funded_reservation_id, model, agent_kind, run_kind, title, prompt_snippet, queued_at, started_at, updated_at, last_heartbeat_at, finished_at, error, metadata_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_key) DO UPDATE SET
        session_id = COALESCE(excluded.session_id, ${TABLE}.session_id),
        op_id = COALESCE(excluded.op_id, ${TABLE}.op_id),
        project_id = excluded.project_id,
        account_id = COALESCE(excluded.account_id, ${TABLE}.account_id),
        approver_account_id = COALESCE(excluded.approver_account_id, ${TABLE}.approver_account_id),
        host_id = COALESCE(excluded.host_id, ${TABLE}.host_id),
        path = COALESCE(excluded.path, ${TABLE}.path),
        thread_id = COALESCE(excluded.thread_id, ${TABLE}.thread_id),
        message_id = COALESCE(excluded.message_id, ${TABLE}.message_id),
        parent_message_id = COALESCE(excluded.parent_message_id, ${TABLE}.parent_message_id),
        state = excluded.state,
        terminal = excluded.terminal,
        payment_source_kind = CASE
          WHEN excluded.payment_source_kind IS NOT NULL
               AND excluded.payment_source_kind != 'unknown'
          THEN excluded.payment_source_kind
          ELSE ${TABLE}.payment_source_kind
        END,
        payment_source_id = COALESCE(excluded.payment_source_id, ${TABLE}.payment_source_id),
        payment_source_label = COALESCE(excluded.payment_source_label, ${TABLE}.payment_source_label),
        payment_source_owner_account_id = COALESCE(excluded.payment_source_owner_account_id, ${TABLE}.payment_source_owner_account_id),
        site_funded_reservation_id = COALESCE(excluded.site_funded_reservation_id, ${TABLE}.site_funded_reservation_id),
        model = COALESCE(excluded.model, ${TABLE}.model),
        agent_kind = COALESCE(?, ${TABLE}.agent_kind),
        run_kind = COALESCE(excluded.run_kind, ${TABLE}.run_kind),
        title = COALESCE(excluded.title, ${TABLE}.title),
        prompt_snippet = COALESCE(excluded.prompt_snippet, ${TABLE}.prompt_snippet),
        queued_at = COALESCE(${TABLE}.queued_at, excluded.queued_at),
        started_at = COALESCE(excluded.started_at, ${TABLE}.started_at),
        updated_at = excluded.updated_at,
        publication_revision = ${TABLE}.publication_revision + 1,
        publication_pending = 1,
        last_heartbeat_at = COALESCE(excluded.last_heartbeat_at, ${TABLE}.last_heartbeat_at),
        finished_at = CASE
          WHEN excluded.terminal = 1 THEN COALESCE(excluded.finished_at, ${TABLE}.finished_at, excluded.updated_at)
          ELSE NULL
        END,
        error = COALESCE(excluded.error, ${TABLE}.error),
        metadata_json = COALESCE(excluded.metadata_json, ${TABLE}.metadata_json)`,
  ).run(
    key,
    clean(opts.session_id),
    clean(opts.op_id),
    clean(opts.project_id),
    clean(opts.account_id),
    clean(opts.approver_account_id),
    clean(opts.host_id) ?? localProjectHostId(),
    clean(opts.path),
    clean(opts.thread_id),
    clean(opts.message_id),
    clean(opts.parent_message_id),
    state,
    terminal,
    clean(opts.payment_source_kind) ?? "unknown",
    clean(opts.payment_source_id),
    clean(opts.payment_source_label),
    clean(opts.payment_source_owner_account_id),
    clean(opts.site_funded_reservation_id),
    clean(opts.model),
    clean(opts.agent_kind) ?? "codex",
    clean(opts.run_kind),
    clean(opts.title),
    clean(opts.prompt_snippet),
    opts.queued_at ?? null,
    opts.started_at ?? null,
    now,
    opts.last_heartbeat_at ?? null,
    opts.finished_at ?? null,
    clean(opts.error),
    metadata,
    clean(opts.agent_kind),
  );
  const row = getAcpSession(key)!;
  publishAcpSession(row);
  return row;
}

export function upsertAcpSessionFromRequest({
  request,
  state,
  op_id,
  session_id,
  started_at,
  last_heartbeat_at,
  finished_at,
  error,
}: {
  request: AcpJobRequest;
  state: AcpSessionState;
  op_id?: string;
  session_id?: string | null;
  started_at?: number | null;
  last_heartbeat_at?: number | null;
  finished_at?: number | null;
  error?: string | null;
}): AcpSessionRow {
  const chat: AcpChatContext | undefined = request.chat;
  return upsertAcpSession({
    session_id: session_id ?? request.session_id,
    op_id,
    project_id: chat?.project_id ?? request.project_id,
    account_id: request.account_id,
    approver_account_id: request.account_id,
    path: chat?.path,
    thread_id: chat?.thread_id,
    message_id: chat?.message_id,
    parent_message_id: chat?.parent_message_id,
    state,
    payment_source_kind: "unknown",
    model: modelFromRequest(request),
    agent_kind: agentKindFromRequest(request),
    run_kind: "interactive",
    title: chat?.thread_title,
    prompt_snippet: promptSnippet(request),
    queued_at: state === "queued" ? Date.now() : undefined,
    started_at,
    last_heartbeat_at,
    finished_at,
    error,
    metadata: {
      request_kind: request.request_kind ?? "codex",
    },
  });
}

export function upsertAcpSessionFromJob(
  row: AcpSessionJobMirrorRow,
): AcpSessionRow {
  const request = decodeJobRequest(row);
  const state = sessionStateFromJobState(row.state);
  const chat = request.chat;
  return upsertAcpSession({
    session_id: row.session_id ?? request.session_id,
    op_id: row.op_id,
    project_id: row.project_id,
    account_id: row.account_id ?? request.account_id,
    approver_account_id: request.account_id,
    path: row.path,
    thread_id: row.thread_id,
    message_id: row.assistant_message_id || chat?.message_id,
    parent_message_id: row.user_message_id || chat?.parent_message_id,
    state,
    payment_source_kind: "unknown",
    model: modelFromRequest(request),
    agent_kind: agentKindFromRequest(request),
    run_kind: "interactive",
    title: chat?.thread_title,
    prompt_snippet: promptSnippet(request),
    queued_at: row.created_at,
    started_at: row.started_at ?? (state === "running" ? row.updated_at : null),
    last_heartbeat_at:
      state === "running" ? (row.updated_at ?? Date.now()) : undefined,
    finished_at: row.finished_at,
    error: row.error,
    metadata: {
      request_kind: request.request_kind ?? "codex",
      send_mode: chat?.send_mode,
      worker_started_at: row.started_at ?? undefined,
    },
  });
}

export function heartbeatAcpSession({
  session_id,
  op_id,
  project_id,
  path,
  message_id,
}: {
  session_id?: string | null;
  op_id?: string | null;
  project_id?: string | null;
  path?: string | null;
  message_id?: string | null;
}): void {
  ensureInit();
  const key = sessionKey({ session_id, op_id, project_id, path, message_id });
  if (!key) return;
  const now = Date.now();
  getAcpDatabase()
    .prepare(
      `UPDATE ${TABLE}
        SET last_heartbeat_at = ?,
            publication_revision = publication_revision + 1,
            publication_pending = 1,
            updated_at = ?,
            session_id = COALESCE(?, session_id)
        WHERE session_key = ?
          AND terminal = 0`,
    )
    .run(now, now, clean(session_id), key);
  publishAcpSession(getAcpSession(key));
}

export function getAcpSession(session_key: string): AcpSessionRow | undefined {
  ensureInit();
  return getAcpDatabase()
    .prepare(`SELECT * FROM ${TABLE} WHERE session_key = ?`)
    .get(session_key) as AcpSessionRow | undefined;
}

export function getAcpSessionByOpId(op_id: string): AcpSessionRow | undefined {
  ensureInit();
  return getAcpDatabase()
    .prepare(`SELECT * FROM ${TABLE} WHERE op_id = ?`)
    .get(op_id) as AcpSessionRow | undefined;
}

export function listAcpSessions({
  activeOnly = false,
  limit = 50,
}: {
  activeOnly?: boolean;
  limit?: number;
} = {}): AcpSessionRow[] {
  ensureInit();
  const max = Math.max(1, Math.floor(limit));
  const where = activeOnly
    ? `INDEXED BY acp_sessions_state_updated_idx WHERE ${ACTIVE}`
    : "";
  return getAcpDatabase()
    .prepare(
      `SELECT * FROM ${TABLE}
       ${where}
       ORDER BY terminal ASC, updated_at DESC
       LIMIT ?`,
    )
    .all(max) as AcpSessionRow[];
}
