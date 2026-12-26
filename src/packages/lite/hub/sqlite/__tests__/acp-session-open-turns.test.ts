/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { DatabaseSync } from "node:sqlite";

const mockDb = new DatabaseSync(":memory:");
jest.mock("../acp-database", () => ({ getAcpDatabase: () => mockDb }));

import {
  closeSessionTurn,
  getSessionOpenTurn,
  setSessionOpenTurn,
  stopSessionOpenTurn,
} from "../acp-session-open-turns";

describe("sessions with a turn their agent never ended", () => {
  it("is open from the turn's start until the agent ends it", () => {
    expect(getSessionOpenTurn("s1")).toBeUndefined();
    setSessionOpenTurn("s1", "open");
    expect(getSessionOpenTurn("s1")).toBe("open");
    expect(getSessionOpenTurn("s2")).toBeUndefined();
    closeSessionTurn("s1");
    expect(getSessionOpenTurn("s1")).toBeUndefined();
    closeSessionTurn("s1"); // nothing to close: fine
  });

  it("keeps what is known of the turn, until the next one", () => {
    setSessionOpenTurn("s1", "open");
    setSessionOpenTurn("s1", "ended");
    expect(getSessionOpenTurn("s1")).toBe("ended");
    setSessionOpenTurn("s1", "stopped");
    expect(getSessionOpenTurn("s1")).toBe("stopped");
    setSessionOpenTurn("s1", "open");
    expect(getSessionOpenTurn("s1")).toBe("open");
    closeSessionTurn("s1");
  });

  it("is stopped or withdrawn only while it is that turn's", () => {
    const at = { session_id: "s1", from: Date.now() - 1000 };
    setSessionOpenTurn("s1", "open");
    for (const turn of ["stopped", "withdrawn"] as const) {
      expect(stopSessionOpenTurn({ ...at, to: Date.now(), turn })).toBe(true);
      expect(getSessionOpenTurn("s1")).toBe(turn);
    }
    setSessionOpenTurn("s1", "open");
    const to = at.from + 1;
    expect(stopSessionOpenTurn({ ...at, to, turn: "stopped" })).toBe(false);
    expect(getSessionOpenTurn("s1")).toBe("open");
    closeSessionTurn("s1");
  });

  it("never reads a mark it doesn't know as one to go on with", () => {
    setSessionOpenTurn("s1", "from a newer version" as any);
    expect(getSessionOpenTurn("s1")).toBe("unknown");
    setSessionOpenTurn("s1", "withdrawn");
    expect(getSessionOpenTurn("s1")).toBe("withdrawn");
    closeSessionTurn("s1");
  });

  it("reads marks from before there was more to know", () => {
    mockDb.exec("DROP TABLE acp_session_open_turns");
    mockDb.exec(
      "CREATE TABLE acp_session_open_turns (session_id TEXT PRIMARY KEY, opened_at INTEGER NOT NULL)",
    );
    mockDb
      .prepare(
        "INSERT INTO acp_session_open_turns(session_id,opened_at) VALUES(?,?)",
      )
      .run("before", Date.now());
    expect(getSessionOpenTurn("before")).toBe("open");
    setSessionOpenTurn("before", "ended");
    expect(getSessionOpenTurn("before")).toBe("ended");
    closeSessionTurn("before");
  });

  it("forgets marks older than 30 days", () => {
    mockDb
      .prepare(
        "INSERT INTO acp_session_open_turns(session_id,opened_at) VALUES(?,?)",
      )
      .run("old", Date.now() - 31 * 24 * 60 * 60 * 1000);
    expect(getSessionOpenTurn("old")).toBeUndefined();
    setSessionOpenTurn("s3", "open"); // also removes the old ones
    const left = mockDb
      .prepare("SELECT session_id FROM acp_session_open_turns")
      .all()
      .map((row: any) => row.session_id);
    expect(left).toEqual(["s3"]);
  });
});
