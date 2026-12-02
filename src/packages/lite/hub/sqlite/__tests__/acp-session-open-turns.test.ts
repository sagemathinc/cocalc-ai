/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { DatabaseSync } from "node:sqlite";

const mockDb = new DatabaseSync(":memory:");
jest.mock("../acp-database", () => ({ getAcpDatabase: () => mockDb }));

import {
  closeSessionTurn,
  isSessionTurnOpen,
  openSessionTurn,
} from "../acp-session-open-turns";

describe("sessions with a turn their agent never ended", () => {
  it("is open from the turn's start until the agent ends it", () => {
    expect(isSessionTurnOpen("s1")).toBe(false);
    openSessionTurn("s1");
    openSessionTurn("s1"); // the next turn after a stop: still one mark
    expect(isSessionTurnOpen("s1")).toBe(true);
    expect(isSessionTurnOpen("s2")).toBe(false);
    closeSessionTurn("s1");
    expect(isSessionTurnOpen("s1")).toBe(false);
    closeSessionTurn("s1"); // nothing to close: fine
  });

  it("forgets marks older than 30 days", () => {
    mockDb
      .prepare(
        "INSERT INTO acp_session_open_turns(session_id,opened_at) VALUES(?,?)",
      )
      .run("old", Date.now() - 31 * 24 * 60 * 60 * 1000);
    expect(isSessionTurnOpen("old")).toBe(false);
    openSessionTurn("s3"); // also removes the old ones
    const left = mockDb
      .prepare("SELECT session_id FROM acp_session_open_turns")
      .all()
      .map((row: any) => row.session_id);
    expect(left).toEqual(["s3"]);
  });
});
