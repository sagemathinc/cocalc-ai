/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import type { SessionOpenTurn } from "@cocalc/ai/acp";
import { getAcpDatabase } from "./acp-database";

// Which saved agent sessions have a turn their agent never ended (see
// harness-client's sessionOpenTurns): a mark left when the session's process
// stopped mid-turn, so its next resume tells the agent what happened. `turn` is
// what is known of it; null (a row from before that column) is "open".

function database() {
  const db = getAcpDatabase();
  db.exec(`CREATE TABLE IF NOT EXISTS acp_session_open_turns (
    session_id TEXT PRIMARY KEY, opened_at INTEGER NOT NULL, turn TEXT)`);
  if (
    !(
      db.prepare("PRAGMA table_info(acp_session_open_turns)").all() as {
        name: string;
      }[]
    ).some(({ name }) => name === "turn")
  )
    db.exec("ALTER TABLE acp_session_open_turns ADD COLUMN turn TEXT");
  return db;
}

// A mark this old is from a turn too long ago to matter.
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

export function getSessionOpenTurn(
  session_id: string,
): SessionOpenTurn | undefined {
  const row = database()
    .prepare(
      "SELECT opened_at,turn FROM acp_session_open_turns WHERE session_id=?",
    )
    .get(session_id);
  if (
    typeof row?.opened_at !== "number" ||
    row.opened_at < Date.now() - MAX_AGE_MS
  )
    return undefined;
  switch (row.turn) {
    case null: // from before there was more to know
    case "open":
      return "open";
    case "ended":
    case "stopped":
    case "withdrawn":
      return row.turn;
    default:
      // Never "open", which tells the agent to go on.
      return "unknown";
  }
}

export function setSessionOpenTurn(
  session_id: string,
  turn: SessionOpenTurn,
): void {
  database()
    .prepare(
      `INSERT INTO acp_session_open_turns(session_id,opened_at,turn) VALUES(?,?,?)
       ON CONFLICT(session_id) DO UPDATE SET opened_at=excluded.opened_at,turn=excluded.turn`,
    )
    .run(session_id, Date.now(), turn);
  database()
    .prepare("DELETE FROM acp_session_open_turns WHERE opened_at<?")
    .run(Date.now() - MAX_AGE_MS);
}

/** A person stopped a turn (or its sender withdrew it) that its agent didn't end:
 * the session's next turn isn't told to go on with it. Only
 * the mark of that turn, made while it ran (`from`..`to`), never a later one. */
export function stopSessionOpenTurn({
  session_id,
  from,
  to,
  turn,
}: {
  session_id: string;
  from: number;
  to: number;
  turn: "stopped" | "withdrawn";
}): boolean {
  return (
    Number(
      database()
        .prepare(
          `UPDATE acp_session_open_turns SET turn=?
           WHERE session_id=? AND opened_at BETWEEN ? AND ?`,
        )
        .run(turn, session_id, from, to).changes,
    ) > 0
  );
}

export function closeSessionTurn(session_id: string): void {
  database()
    .prepare("DELETE FROM acp_session_open_turns WHERE session_id=?")
    .run(session_id);
}
