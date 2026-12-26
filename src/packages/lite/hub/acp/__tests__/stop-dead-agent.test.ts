/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import type { Client as ConatClient } from "@cocalc/conat/core/client";
import * as chatServer from "@cocalc/chat/server";
import {
  closeAcpDatabase,
  getAcpDatabase,
  initAcpDatabase,
} from "../../sqlite/acp-database";
import {
  claimNextQueuedAcpJobForThread,
  enqueueAcpJob,
  getAcpJobByOpId,
  listAcpJobsByRecoveryParent,
  listQueuedAcpJobs,
  setAcpJobState,
} from "../../sqlite/acp-jobs";
import { listPendingAcpInterrupts } from "../../sqlite/acp-interrupts";
import {
  closeSessionTurn,
  getSessionOpenTurn,
  setSessionOpenTurn,
} from "../../sqlite/acp-session-open-turns";
import * as turns from "../../sqlite/acp-turns";
import { acpTestInternals } from "../index";

jest.mock("@cocalc/chat/server", () => ({
  acquireChatSyncDB: jest.fn(),
  releaseChatSyncDB: jest.fn(async () => {}),
}));

beforeAll(() => {
  closeAcpDatabase();
  initAcpDatabase({ filename: ":memory:" });
  turns.ensureAcpTurnsSchema();
  listQueuedAcpJobs();
  acpTestInternals.initializeAcpRuntime({
    sync: { akv: () => ({}) },
  } as unknown as ConatClient);
});
afterAll(() => closeAcpDatabase());

function makeSyncdb(rows: any[] = []) {
  return {
    isReady: () => true,
    get: (where?: any) => {
      if (where == null) return rows;
      return rows.filter((row) =>
        Object.entries(where ?? {}).every(([k, v]) => row[k] === v),
      );
    },
    get_one: (where: any) =>
      rows.find((row) =>
        Object.entries(where ?? {}).every(([k, v]) => row[k] === v),
      ),
    set: (val: any) => {
      const idx = rows.findIndex((row) =>
        row.message_id && val.message_id
          ? row.message_id === val.message_id
          : row.event === val.event &&
            row.date === val.date &&
            row.sender_id === val.sender_id,
      );
      if (idx >= 0) {
        rows[idx] = { ...rows[idx], ...val };
      } else {
        rows.push({ ...val });
      }
    },
    commit: jest.fn(),
    save: jest.fn(async () => {}),
    close: async () => {},
  };
}

function makeRequest() {
  return {
    project_id: "00000000-1000-4000-8000-000000000000",
    account_id: "00000000-1000-4000-8000-000000000001",
    session_id: "session-1",
    prompt: "test",
    config: {
      workingDirectory: "/tmp",
    },
    chat: {
      project_id: "00000000-1000-4000-8000-000000000000",
      path: "/tmp/stop-dead-agent.chat",
      thread_id: "thread-1",
      parent_message_id: "user-1",
      message_id: "assistant-1",
      message_date: "2026-03-16T00:00:01.000Z",
      sender_id: "openai-codex-agent",
    },
  };
}

describe("a Stop with the message id that the page sends, after the agent's program ended", () => {
  const CODE = "acp_harness_killed";
  const DETAIL = JSON.stringify({ agent: "Claude", oom: false, ended: true });
  const RUNTIME = { version: 1, kind: "acp", profile: {} };
  let rows: any[];
  const recover = async (op_id: string) =>
    await acpTestInternals.enqueueFailureRecoveryContinuation({
      client: {} as ConatClient,
      job: getAcpJobByOpId(op_id)!,
      recoveryCode: CODE,
      recoveryDetail: DETAIL,
    });
  // The page's Interrupt gives the agent's session id as the thread, in both
  // places; the Stop of a waiting message gives the chat's.
  const stop = async (
    message_id: string,
    thread = "thread-1",
    expected_session_id?: string,
  ) =>
    await acpTestInternals.handleInterruptRequest({
      ...makeRequest(),
      threadId: thread,
      chat: { ...makeRequest().chat, thread_id: thread, message_id },
      expected_message_id: message_id,
      expected_session_id,
    } as any);
  // What the next prompt of this session is told (harness-client).
  const told = () => getSessionOpenTurn("claude-session");
  const lease = {
    key: {
      project_id: makeRequest().project_id,
      path: makeRequest().chat.path,
      message_date: makeRequest().chat.message_date,
    },
    owner_instance_id: "worker",
  };

  // The program has ended: no lease any more, and the session is marked.
  const cutOff = (recorded = true) => {
    const { op_id } = enqueueAcpJob({
      ...makeRequest(),
      runtime: RUNTIME,
    } as any);
    claimNextQueuedAcpJobForThread({
      project_id: makeRequest().project_id,
      path: makeRequest().chat.path,
      thread_id: "thread-1",
      worker_id: "worker",
      worker_bundle_version: "v",
    });
    turns.startAcpTurnLease({
      context: makeRequest().chat,
      session_id: "claude-session",
      owner_instance_id: lease.owner_instance_id,
      pid: 1,
      approver_account_id: makeRequest().account_id,
    });
    setSessionOpenTurn("claude-session", "ended");
    turns.finalizeAcpTurnLease({ ...lease, state: "error" });
    if (recorded) record(op_id);
    return op_id;
  };
  const record = (op_id: string) =>
    setAcpJobState({
      op_id,
      state: "error",
      error: "ended",
      recovery_code: CODE,
      recovery_detail: DETAIL,
    });

  beforeEach(() => {
    rows = [];
    getAcpDatabase().prepare("DELETE FROM acp_jobs").run();
    getAcpDatabase().prepare("DELETE FROM acp_turns").run();
    closeSessionTurn("claude-session");
    (chatServer.acquireChatSyncDB as jest.Mock).mockImplementation(async () =>
      makeSyncdb(rows),
    );
  });

  const THREADS = ["thread-1", "claude-session"];

  it.each(THREADS)(
    "before its worker recorded how it ended (%s): not resumed",
    async (thread) => {
      const op_id = cutOff(false);
      expect(await stop(op_id, thread)).toMatchObject({
        ok: true,
        state: "queued",
      });
      record(op_id);
      expect(await recover(op_id)).toBeUndefined();
      expect(
        listAcpJobsByRecoveryParent({ recovery_parent_op_id: op_id }),
      ).toEqual([]);
      expect(getAcpJobByOpId(op_id)?.recovery_code).toBeNull();
      expect(told()).toBe("stopped");
    },
  );

  it.each(THREADS)(
    "before the continuation is queued (%s): none is",
    async (thread) => {
      const op_id = cutOff();
      expect(told()).toBe("ended");
      expect(await stop(op_id, thread)).toMatchObject({
        ok: true,
        state: "interrupted",
      });
      expect(told()).toBe("stopped");
      expect(await recover(op_id)).toBeUndefined();
      expect(
        listAcpJobsByRecoveryParent({ recovery_parent_op_id: op_id }),
      ).toEqual([]);
    },
  );

  it.each(["the turn that ended", "the message that waits", "its reply"])(
    "while the continuation waits, with the id of %s: it never runs",
    async (which) => {
      const op_id = cutOff();
      const waiting = (await recover(op_id))!;
      const shown = () =>
        rows.find((row) => row.message_id === waiting.user_message_id);
      // the page offers to stop it
      expect(shown().acp_resume_at).toBe(waiting.available_at);
      const id = {
        "the turn that ended": op_id,
        "the message that waits": waiting.user_message_id,
        "its reply": waiting.op_id,
      }[which]!;
      expect(await stop(id)).toMatchObject({
        ok: true,
        state: "interrupted",
      });
      expect(getAcpJobByOpId(waiting.op_id)?.state).toBe("canceled");
      // (its worker had not cleared this yet)
      expect(getAcpJobByOpId(op_id)?.recovery_code).toBeNull();
      expect(shown().acp_resume_at).toBeNull();
      expect(told()).toBe("stopped");
      // pressed again: nothing more to stop
      expect(await stop(waiting.user_message_id)).toMatchObject({
        ok: false,
        state: "stale",
      });
    },
  );

  it("the page's Interrupt while the continuation waits: it never runs", async () => {
    const op_id = cutOff();
    const waiting = (await recover(op_id))!;
    // another session, or a session that isn't this turn's: nothing
    for (const [thread, expected] of [
      ["other-session", undefined],
      ["claude-session", "other-session"],
    ] as const)
      expect(await stop(op_id, thread, expected)).toMatchObject({
        ok: false,
        state: "stale",
      });
    expect(await stop("some-other-message", "claude-session")).toMatchObject({
      state: "stale",
    });
    expect(getAcpJobByOpId(waiting.op_id)?.state).toBe("queued");
    expect(told()).toBe("ended");
    expect(await stop(op_id, "claude-session", "claude-session")).toMatchObject(
      { ok: true, state: "interrupted" },
    );
    expect(getAcpJobByOpId(waiting.op_id)?.state).toBe("canceled");
    expect(told()).toBe("stopped");
  });

  it("an old id stops no newer turn, and changes no later mark", async () => {
    const op_id = cutOff();
    const waiting = (await recover(op_id))!;
    const later = Date.now() + 60_000;
    getAcpDatabase()
      .prepare("UPDATE acp_jobs SET state='running' WHERE op_id=?")
      .run(waiting.op_id);
    getAcpDatabase()
      .prepare("UPDATE acp_session_open_turns SET opened_at=?")
      .run(later);
    expect(await stop(op_id)).toMatchObject({ ok: false, state: "stale" });
    expect(getAcpJobByOpId(waiting.op_id)).toMatchObject({
      state: "running",
      stop_asked_at: null,
    });
    expect(told()).toBe("ended");
    // nor another turn's continuation
    getAcpDatabase()
      .prepare("UPDATE acp_jobs SET state='queued' WHERE op_id=?")
      .run(waiting.op_id);
    expect(await stop("some-other-message")).toMatchObject({
      state: "stale",
    });
    expect(getAcpJobByOpId(waiting.op_id)?.state).toBe("queued");
  });

  it("a Stop without an id, while another turn runs: that turn is asked to stop too", async () => {
    const ended = cutOff();
    const chat = {
      ...makeRequest().chat,
      parent_message_id: "user-2",
      message_id: "assistant-2",
      message_date: "2026-03-16T00:01:01.000Z",
    };
    const { op_id: running } = enqueueAcpJob({
      ...makeRequest(),
      chat,
      runtime: RUNTIME,
    } as any);
    claimNextQueuedAcpJobForThread({
      project_id: chat.project_id,
      path: chat.path,
      thread_id: "thread-1",
      worker_id: "worker",
      worker_bundle_version: "v",
    });
    turns.startAcpTurnLease({
      context: chat,
      session_id: "claude-session",
      owner_instance_id: lease.owner_instance_id,
      pid: 1,
      approver_account_id: makeRequest().account_id,
    });
    expect(getAcpJobByOpId(running)?.state).toBe("running");
    // as from the list of agent sessions (server/ai/acp-sessions.ts)
    const response = await acpTestInternals.handleInterruptRequest({
      project_id: chat.project_id,
      account_id: makeRequest().account_id,
      threadId: "thread-1",
      chat: { ...chat, message_date: "" },
    } as any);
    expect(response).toMatchObject({ ok: true, state: "queued" });
    expect(
      listPendingAcpInterrupts().filter((row) => row.path === chat.path),
    ).toMatchObject([{ thread_id: "thread-1" }]);
    expect(await recover(ended)).toBeUndefined();
  });

  it("a Stop of an earlier run of the job doesn't count", async () => {
    const op_id = cutOff();
    getAcpDatabase()
      .prepare("UPDATE acp_jobs SET stop_asked_at=started_at-1 WHERE op_id=?")
      .run(op_id);
    expect(await recover(op_id)).toMatchObject({ state: "queued" });
  });
});
