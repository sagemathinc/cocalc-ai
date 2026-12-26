/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  closeAcpDatabase,
  getAcpDatabase,
  initAcpDatabase,
} from "../acp-database";
import {
  enqueueAcpJob,
  setAcpJobState,
  stopAcpDeadAgentResumes,
} from "../acp-jobs";

it("a Stop of a dead agent's turn leaves its worker no gap to queue the resume in", () => {
  const dir = mkdtempSync(join(tmpdir(), "acp-stop-"));
  closeAcpDatabase();
  const filename = join(dir, "acp.db");
  initAcpDatabase({ filename });
  const worker = new DatabaseSync(filename, { timeout: 0 });
  try {
    const request = (n: number) => ({
      project_id: "00000000-1000-4000-8000-000000000000",
      account_id: "00000000-1000-4000-8000-000000000001",
      session_id: "session-1",
      prompt: `turn ${n}`,
      chat: {
        project_id: "00000000-1000-4000-8000-000000000000",
        path: "/tmp/stop.chat",
        thread_id: "thread-1",
        parent_message_id: `user-${n}`,
        message_id: `assistant-${n}`,
        message_date: `2026-01-01T00:00:0${n}.000Z`,
        sender_id: "openai-codex-agent",
      },
    });
    const { op_id } = enqueueAcpJob(request(1) as any);
    setAcpJobState({ op_id, state: "error", recovery_code: "died" });
    const db = getAcpDatabase();
    const prepare = db.prepare.bind(db);
    // The worker, another process, tries to write before each step of the Stop.
    const tries: string[] = [];
    const spy = jest.spyOn(db, "prepare").mockImplementation(((sql: string) => {
      if (/^\s*UPDATE acp_jobs/.test(sql)) {
        try {
          worker.exec("BEGIN IMMEDIATE");
          worker.exec("ROLLBACK");
          tries.push("wrote");
        } catch (err) {
          tries.push(`${err}`);
        }
      }
      return prepare(sql);
    }) as any);
    const stopped = stopAcpDeadAgentResumes({
      project_id: request(1).project_id,
      path: request(1).chat.path,
      thread_id: "thread-1",
      message_id: op_id,
      recovery_reasons: ["ended"],
      recovery_codes: ["died"],
    });
    spy.mockRestore();
    expect(stopped.withdrawn.map((row) => row.op_id)).toEqual([op_id]);
    expect(tries).toHaveLength(3);
    for (const result of tries) expect(result).toMatch(/locked/);
    // and after the Stop it can't any more
    expect(
      enqueueAcpJob(
        {
          ...request(2),
          recovery_parent_op_id: op_id,
          recovery_reason: "ended",
          recovery_count: 1,
        } as any,
        { require_parent_fence_intent: "died" },
      ),
    ).toBeUndefined();
  } finally {
    worker.close();
    closeAcpDatabase();
    rmSync(dir, { recursive: true });
  }
});
