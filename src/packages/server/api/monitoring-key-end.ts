/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/*
The end of a host monitoring key is on record or it doesn't happen.

Every path that deletes API key rows deletes with RETURNING inside a
transaction and passes the deleted rows here, on the same client: for each
host monitoring key among them, both audit events (api_key_monitoring_revoked
and api_key_deleted) are written in that transaction (a failed write rolls the
delete back), and its cluster directory entry is queued for removal in the
same transaction. The removal itself runs after commit and is retried from the
queue until it succeeds, by key id (the key row is gone by then).
*/

import getLogger from "@cocalc/backend/logger";
import getPool from "@cocalc/database/pool";
import centralLog from "@cocalc/database/postgres/central-log";
import { deleteClusterAccountApiKeyDirectoryEntry } from "@cocalc/server/inter-bay/accounts";
import { isHostMonitoringApiKeyPrincipal } from "./api-key-scope";
import { normalizeApiKeyAuditValue } from "./api-key-audit";

const log = getLogger("server:api:monitoring-key-end");

type Db = { query: (sql: string, params?: any[]) => Promise<any> };

export interface DeletedApiKeyRow {
  id: number;
  key_id: string | null;
  capabilities?: string[] | null;
  scope?: any;
}

let schemaReady: Promise<void> | undefined;
export function ensureApiKeyDirectoryCleanupSchema(): Promise<void> {
  schemaReady ??= getPool()
    .query(
      `CREATE TABLE IF NOT EXISTS api_key_directory_cleanups (
         key_id TEXT PRIMARY KEY,
         account_id UUID NOT NULL,
         home_bay_id TEXT NOT NULL,
         created TIMESTAMPTZ NOT NULL DEFAULT NOW(),
         attempts INTEGER NOT NULL DEFAULT 0,
         last_error TEXT
       )`,
    )
    .then(() => undefined)
    .catch((err) => {
      schemaReady = undefined;
      throw err;
    });
  return schemaReady;
}

/** Inside the caller's transaction, right after its DELETE ... RETURNING:
 * the audit events and the queued directory removal of every host
 * monitoring key among the deleted rows. Throws (so the caller rolls back)
 * when any of them can't be written. Returns the queued key ids. */
export async function recordHostMonitoringKeyEnds(
  db: Db,
  rows: DeletedApiKeyRow[],
  {
    account_id,
    home_bay_id,
    actor_account_id,
    reason,
  }: {
    account_id: string;
    home_bay_id: string;
    /** null for a system action (never attributed to the owner) */
    actor_account_id: string | null;
    reason: string;
  },
): Promise<string[]> {
  const ended = rows.filter((row) =>
    isHostMonitoringApiKeyPrincipal(row as any),
  );
  if (ended.length === 0) return [];
  await ensureApiKeyDirectoryCleanupSchema();
  const queued: string[] = [];
  for (const row of ended) {
    await centralLog({
      event: "api_key_monitoring_revoked",
      value: {
        actor_account_id,
        owner_account_id: account_id,
        api_key_id: row.id,
        key_id: row.key_id,
        reason,
      },
      client: db,
    });
    await centralLog({
      event: "api_key_deleted",
      value: normalizeApiKeyAuditValue({
        account_id,
        api_key_id: row.id,
        key_id: row.key_id,
        source: "account-api-key-management",
      }),
      client: db,
    });
    if (row.key_id) {
      await db.query(
        `INSERT INTO api_key_directory_cleanups (key_id, account_id, home_bay_id)
         VALUES ($1, $2, $3) ON CONFLICT (key_id) DO NOTHING`,
        [row.key_id, account_id, home_bay_id],
      );
      queued.push(row.key_id);
    }
  }
  return queued;
}

/** After commit: remove the queued directory entries (all of them, or the
 * given key ids). A failure stays queued for the next retry. */
export async function flushApiKeyDirectoryCleanups(
  key_ids?: string[],
): Promise<{ done: number; failed: number }> {
  if (key_ids != null && key_ids.length === 0) return { done: 0, failed: 0 };
  await ensureApiKeyDirectoryCleanupSchema();
  const pool = getPool();
  const { rows } = await pool.query(
    key_ids == null
      ? `SELECT key_id, account_id, home_bay_id FROM api_key_directory_cleanups
          ORDER BY created LIMIT 100`
      : `SELECT key_id, account_id, home_bay_id FROM api_key_directory_cleanups
          WHERE key_id = ANY($1::TEXT[])`,
    key_ids == null ? [] : [key_ids],
  );
  let done = 0;
  let failed = 0;
  for (const row of rows) {
    try {
      await deleteClusterAccountApiKeyDirectoryEntry({
        key_id: row.key_id,
        account_id: row.account_id,
        home_bay_id: row.home_bay_id,
      });
      await pool.query(
        "DELETE FROM api_key_directory_cleanups WHERE key_id=$1",
        [row.key_id],
      );
      done += 1;
    } catch (err) {
      failed += 1;
      log.warn("API key directory cleanup deferred", {
        key_id: row.key_id,
        err: `${err}`,
      });
      await pool
        .query(
          `UPDATE api_key_directory_cleanups
              SET attempts = attempts + 1, last_error = $2
            WHERE key_id = $1`,
          [row.key_id, `${err}`.slice(0, 500)],
        )
        .catch(() => {});
    }
  }
  return { done, failed };
}
