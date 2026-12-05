/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { getAcpDatabase } from "./acp-database";

// Which saved agent sessions have a turn their agent never ended (see
// harness-client's sessionOpenTurns): a mark left when the session's process
// stopped mid-turn, so its next resume tells the agent what happened.

function database() {
  const db = getAcpDatabase();
  db.exec(`CREATE TABLE IF NOT EXISTS acp_session_open_turns (
    session_id TEXT PRIMARY KEY, opened_at INTEGER NOT NULL)`);
  return db;
}

// A mark this old is from a turn too long ago to matter.
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

export function isSessionTurnOpen(session_id: string): boolean {
  const row = database()
    .prepare("SELECT opened_at FROM acp_session_open_turns WHERE session_id=?")
    .get(session_id);
  return (
    typeof row?.opened_at === "number" &&
    row.opened_at >= Date.now() - MAX_AGE_MS
  );
}

export function openSessionTurn(session_id: string): void {
  database()
    .prepare(
      `INSERT INTO acp_session_open_turns(session_id,opened_at) VALUES(?,?)
       ON CONFLICT(session_id) DO UPDATE SET opened_at=excluded.opened_at`,
    )
    .run(session_id, Date.now());
  database()
    .prepare("DELETE FROM acp_session_open_turns WHERE opened_at<?")
    .run(Date.now() - MAX_AGE_MS);
}

export function closeSessionTurn(session_id: string): void {
  database()
    .prepare("DELETE FROM acp_session_open_turns WHERE session_id=?")
    .run(session_id);
}
