import { randomUUID } from "node:crypto";
import {
  closeAcpDatabase,
  getAcpDatabase,
  initAcpDatabase,
} from "../../sqlite/acp-database";
import {
  enqueueAcpJob,
  getAcpJobByOpId,
  listAcpJobsByRecoveryParent,
  listQueuedAcpJobs,
} from "../../sqlite/acp-jobs";
import {
  claimAgentRpcReport,
  enqueueAgentRpcReport,
  listDueAgentRpcReports,
  restoreAgentRpcReport,
  takeAgentRpcReportByOpId,
} from "../../sqlite/agent-rpc-reports";
import {
  getSessionOpenTurn,
  setSessionOpenTurn,
} from "../../sqlite/acp-session-open-turns";
import { drainAgentRpcReports } from "../agent-rpc-report";
import { parseTurnOutcome } from "@cocalc/conat/ai/acp/turn-outcome";
import { acpTestInternals, withdrawAgentMessageTurn } from "../index";

jest.mock("@cocalc/chat/server", () => ({
  acquireChatSyncDB: jest.fn(async () => {
    throw new Error("no chat in this test");
  }),
  releaseChatSyncDB: jest.fn(async () => {}),
}));
import * as chatServer from "@cocalc/chat/server";

const ACCOUNT = "00000000-1000-4000-8000-000000000001";
const PROJECT = "00000000-1000-4000-8000-000000000000";
const NETWORK = "88888888-8888-4888-8888-888888888888";
const sender = {
  project_id: "11111111-1111-4111-8111-111111111111",
  agent_id: "22222222-2222-4222-8222-222222222222",
};
const target = {
  project_id: PROJECT,
  agent_id: "44444444-4444-4444-8444-444444444444",
};

function job(attempt_id: string) {
  return enqueueAcpJob({
    project_id: PROJECT,
    account_id: ACCOUNT,
    session_id: randomUUID(),
    prompt: "hi",
    config: { workingDirectory: "/tmp" },
    chat: {
      project_id: PROJECT,
      path: "/tmp/withdraw.chat",
      thread_id: "thread-1",
      parent_message_id: randomUUID(),
      message_id: randomUUID(),
      message_date: new Date().toISOString(),
      sender_id: "openai-codex-agent",
      agent_message: true,
      agent_rpc_execution: {
        version: 3,
        source: sender,
        target,
        target_path: "/tmp/withdraw.chat",
        target_thread_id: "thread-1",
        agent_network_id: NETWORK,
        network_generation: "99999999-9999-4999-8999-999999999999",
        account_generation: 1,
        configured_delivery: "queued",
        principal_account_id: ACCOUNT,
        guidance: false,
        attempt_id,
        report_capability: `${Date.now()}.` + "c".repeat(43),
      },
    },
  } as any);
}

const set = (op_id: string, fields: Record<string, unknown>) => {
  const keys = Object.keys(fields);
  getAcpDatabase()
    .prepare(
      `UPDATE acp_jobs SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE op_id = ?`,
    )
    .run(
      ...keys.map((k) =>
        typeof fields[k] === "object" && fields[k] !== null
          ? JSON.stringify(fields[k])
          : (fields[k] as any),
      ),
      op_id,
    );
};

const withdraw = (attempt_id: string, source = sender) =>
  withdrawAgentMessageTurn(
    source,
    { version: 3, attempt_id, agent_network_id: NETWORK, target } as any,
    ACCOUNT,
  );

beforeAll(() => {
  closeAcpDatabase();
  initAcpDatabase({ filename: ":memory:" });
  listQueuedAcpJobs();
  listDueAgentRpcReports();
});
beforeEach(() => {
  getAcpDatabase().prepare("DELETE FROM acp_jobs").run();
  getAcpDatabase().prepare("DELETE FROM acp_agent_rpc_reports").run();
});
afterAll(() => closeAcpDatabase());

describe("the sender takes back its message", () => {
  it("while its turn waits: canceled, by the sender, with no report", async () => {
    const attempt = randomUUID();
    const mine = job(attempt);
    const result = await withdraw(attempt);
    expect(result).toMatchObject({
      outcome: "accepted",
      reason: "Withdrawn: its turn will not run",
      turn: { state: "ended", outcome: { state: "canceled", by: "sender" } },
    });
    expect(getAcpJobByOpId(mine.op_id)?.state).toBe("canceled");
    expect(
      parseTurnOutcome(getAcpJobByOpId(mine.op_id)?.outcome_json),
    ).toMatchObject({ state: "canceled", by: "sender" });
    expect(listDueAgentRpcReports(Date.now() + 3_600_000)).toHaveLength(0);
    // Once is enough.
    expect(await withdraw(attempt)).toMatchObject({
      outcome: "rejected",
      reason: "Its turn has already ended.",
    });
  });

  it("while held until a usage limit resets, keeping the chain's tool use", async () => {
    const attempt = randomUUID();
    const first = job(attempt);
    set(first.op_id, {
      state: "error",
      started_at: first.created_at + 1,
      finished_at: first.created_at + 2,
      outcome_json: {
        version: 1,
        state: "failed",
        failure: { kind: "limit", scope: "credential" },
        tool_ran: true,
      },
    });
    const held = job(attempt);
    set(held.op_id, {
      created_at: first.created_at + 3,
      recovery_parent_op_id: first.op_id,
      available_at: Date.now() + 3_600_000,
    });
    expect(await withdraw(attempt)).toMatchObject({ outcome: "accepted" });
    expect(getAcpJobByOpId(held.op_id)?.state).toBe("canceled");
    expect(parseTurnOutcome(getAcpJobByOpId(held.op_id)?.outcome_json)).toEqual(
      { version: 1, state: "canceled", by: "sender", tool_ran: true },
    );
  });

  it("not once its turn runs or ended, and never another sender's", async () => {
    const attempt = randomUUID();
    const mine = job(attempt);
    expect(
      await withdraw(attempt, { ...sender, agent_id: randomUUID() }),
    ).toMatchObject({ outcome: "unknown" });
    expect(getAcpJobByOpId(mine.op_id)?.state).toBe("queued");
    set(mine.op_id, { state: "running", started_at: mine.created_at });
    expect(await withdraw(attempt)).toMatchObject({
      outcome: "rejected",
      reason: "Its turn is already running, so it can't be withdrawn.",
      turn: { state: "running" },
    });
    expect(getAcpJobByOpId(mine.op_id)?.state).toBe("running");
  });

  it("while stopped at a limit, before its hold is queued: it never resumes", async () => {
    // Its worker recorded the hold intent, then died before queueing.
    const attempt = randomUUID();
    const mine = job(attempt);
    set(mine.op_id, {
      state: "error",
      // (not later than the mark below)
      started_at: mine.created_at,
      finished_at: mine.created_at + 2,
      recovery_code: "cocalc-hold",
      outcome_json: {
        version: 1,
        state: "failed",
        failure: {
          kind: "limit",
          scope: "credential",
          resets_at: Date.now() + 3_600_000,
        },
        tool_ran: true,
      },
    });
    // (its agent never ended the turn)
    const session_id = getAcpJobByOpId(mine.op_id)!.session_id!;
    setSessionOpenTurn(session_id, "open");
    set(mine.op_id, { finished_at: Date.now() });
    expect(await withdraw(attempt)).toMatchObject({
      outcome: "accepted",
      reason: "Withdrawn: its turn will not resume",
      turn: {
        state: "ended",
        outcome: { state: "canceled", by: "sender", tool_ran: true },
      },
    });
    // its session's next turn isn't told to go on with it
    expect(getSessionOpenTurn(session_id)).toBe("withdrawn");
    expect(getAcpJobByOpId(mine.op_id)?.recovery_code ?? null).toBeNull();
    // The recovery poll has nothing left to hold.
    await acpTestInternals.recoverPendingFailureRecoveryIntents({
      client: { sync: { akv: () => ({}) } } as any,
    });
    expect(
      listAcpJobsByRecoveryParent({ recovery_parent_op_id: mine.op_id }),
    ).toHaveLength(0);
    expect(listDueAgentRpcReports(Date.now() + 3_600_000)).toHaveLength(0);
  });

  it("its chat is projected once more later, whatever happens now", async () => {
    const attempt = randomUUID();
    const mine = job(attempt);
    expect(await withdraw(attempt)).toMatchObject({ outcome: "accepted" });
    // The send's own "queued" projection may still land after this one.
    expect(getAcpJobByOpId(mine.op_id)?.recovery_code).toBe(
      "cocalc-withdrawn-projection",
    );
  });

  it("its chat is updated later if that fails now", async () => {
    const attempt = randomUUID();
    const mine = job(attempt);
    // The chat is unavailable in this test.
    expect(await withdraw(attempt)).toMatchObject({ outcome: "accepted" });
    expect(getAcpJobByOpId(mine.op_id)?.recovery_code).toBe(
      "cocalc-withdrawn-projection",
    );
    const projected: string[] = [];
    // Still failing: kept for the next pass.
    expect(
      await acpTestInternals.retryWithdrawnProjections(10, async () => {
        throw new Error("chat still unavailable");
      }),
    ).toBe(0);
    expect(getAcpJobByOpId(mine.op_id)?.recovery_code).toBe(
      "cocalc-withdrawn-projection",
    );
    expect(
      await acpTestInternals.retryWithdrawnProjections(10, async (row) => {
        projected.push(row.user_message_id);
      }),
    ).toBe(1);
    expect(projected).toEqual([mine.user_message_id]);
    expect(getAcpJobByOpId(mine.op_id)?.recovery_code ?? null).toBeNull();
  });

  it("drops a held report still waiting to be sent", async () => {
    const attempt = randomUUID();
    const first = job(attempt);
    set(first.op_id, {
      state: "error",
      started_at: first.created_at + 1,
      finished_at: first.created_at + 2,
    });
    const held = job(attempt);
    set(held.op_id, {
      created_at: first.created_at + 3,
      recovery_parent_op_id: first.op_id,
      available_at: Date.now() + 3_600_000,
    });
    enqueueAgentRpcReport({
      op_id: `${first.op_id}:held`,
      account_id: ACCOUNT,
      report: { report_id: randomUUID(), phase: "held" } as any,
    });
    expect(listDueAgentRpcReports(Date.now() + 1)).toHaveLength(1);
    expect(await withdraw(attempt)).toMatchObject({ outcome: "accepted" });
    expect(listDueAgentRpcReports(Date.now() + 1)).toHaveLength(0);
  });

  it("withdrawn while the recovery poll queues its hold: no continuation, no report", async () => {
    const attempt = randomUUID();
    const mine = job(attempt);
    set(mine.op_id, {
      state: "error",
      started_at: mine.created_at + 1,
      finished_at: mine.created_at + 2,
      recovery_code: "cocalc-hold",
      outcome_json: {
        version: 1,
        state: "failed",
        failure: {
          kind: "limit",
          scope: "credential",
          resets_at: Date.now() + 3_600_000,
        },
        tool_ran: false,
      },
    });
    // The poll has loaded the job; the sender withdraws it while the poll
    // writes the hold's notice into the chat.
    let withdrawal: any;
    (chatServer.acquireChatSyncDB as jest.Mock).mockImplementationOnce(
      async () => {
        withdrawal = await withdraw(attempt);
        return {
          isReady: () => true,
          get: () => [],
          set: () => {},
          commit: () => {},
          save: async () => {},
        };
      },
    );
    await acpTestInternals.recoverPendingFailureRecoveryIntents({
      client: { sync: { akv: () => ({}) } } as any,
    });
    expect(withdrawal).toMatchObject({
      outcome: "accepted",
      reason: "Withdrawn: its turn will not resume",
    });
    expect(
      listAcpJobsByRecoveryParent({ recovery_parent_op_id: mine.op_id }),
    ).toHaveLength(0);
    expect(listDueAgentRpcReports(Date.now() + 3_600_000)).toHaveLength(0);
  });

  it("withdrawn after its hold is queued, before the hold is claimed: no report", async () => {
    // The worker queued the continuation, then is about to claim the
    // parent's hold intent and send the held report.
    const attempt = randomUUID();
    const parent = job(attempt);
    set(parent.op_id, {
      state: "error",
      started_at: parent.created_at + 1,
      finished_at: parent.created_at + 2,
      recovery_code: "cocalc-hold",
    });
    const next = job(attempt);
    set(next.op_id, {
      created_at: parent.created_at + 3,
      recovery_parent_op_id: parent.op_id,
      available_at: Date.now() + 3_600_000,
    });
    expect(await withdraw(attempt)).toMatchObject({ outcome: "accepted" });
    // The claim now fails, so neither the worker nor the poll reports.
    expect(getAcpJobByOpId(parent.op_id)?.recovery_code ?? null).toBeNull();
    await acpTestInternals.recoverPendingFailureRecoveryIntents({
      client: { sync: { akv: () => ({}) } } as any,
    });
    expect(listDueAgentRpcReports(Date.now() + 3_600_000)).toHaveLength(0);
  });
});

describe("a withdrawal that loses the race to its resumed turn", () => {
  it("is rejected once that turn started, which then runs as usual", async () => {
    const attempt = randomUUID();
    const parent = job(attempt);
    set(parent.op_id, {
      state: "error",
      started_at: parent.created_at + 1,
      finished_at: parent.created_at + 2,
      recovery_code: "cocalc-hold",
    });
    // Another process's worker queues the continuation and claims it just
    // after the withdrawal looked at the chain.
    const turn = require("../agent-rpc-turn");
    const real = turn.agentRpcWithdrawable;
    let next: any;
    const spy = jest
      .spyOn(turn, "agentRpcWithdrawable")
      .mockImplementationOnce((...args: any[]) => {
        const found = real(...args);
        next = job(attempt);
        set(next.op_id, {
          created_at: parent.created_at + 3,
          recovery_parent_op_id: parent.op_id,
          state: "running",
          started_at: Date.now(),
        });
        return found;
      });
    try {
      expect(await withdraw(attempt)).toMatchObject({
        outcome: "rejected",
        reason: "Its turn resumed just now, so it was not withdrawn.",
      });
    } finally {
      spy.mockRestore();
    }
    expect(getAcpJobByOpId(next.op_id)?.state).toBe("running");
    expect(getAcpJobByOpId(parent.op_id)?.outcome_json ?? null).toBeNull();
  });
});

describe("a held report and a withdrawal at the same time", () => {
  function heldChain() {
    const attempt = randomUUID();
    const first = job(attempt);
    set(first.op_id, {
      state: "error",
      started_at: first.created_at + 1,
      finished_at: first.created_at + 2,
    });
    const held = job(attempt);
    set(held.op_id, {
      created_at: first.created_at + 3,
      recovery_parent_op_id: first.op_id,
      available_at: Date.now() + 3_600_000,
    });
    const report_id = randomUUID();
    enqueueAgentRpcReport({
      op_id: `${first.op_id}:held`,
      account_id: ACCOUNT,
      report: { report_id, phase: "held" } as any,
    });
    return { attempt, held, report_id };
  }

  it("a report being sent: the withdrawal waits (rejected, the turn stays held)", async () => {
    const { attempt, held, report_id } = heldChain();
    expect(claimAgentRpcReport(report_id)).toBe(true);
    expect(await withdraw(attempt)).toMatchObject({
      outcome: "rejected",
      reason:
        "Its turn's hold was being reported just now; try withdrawing again.",
    });
    expect(getAcpJobByOpId(held.op_id)?.state).toBe("queued");
  });

  it("a report listed but not yet sent is never sent after the withdrawal", async () => {
    const { attempt } = heldChain();
    const sent: any[] = [];
    // The drain has listed the report; the withdrawal lands before it sends.
    const reports = require("../../sqlite/agent-rpc-reports");
    const real = reports.listDueAgentRpcReports;
    const spy = jest
      .spyOn(reports, "listDueAgentRpcReports")
      .mockImplementationOnce((...args: any[]) => {
        const rows = real(...args);
        withdrawal = withdraw(attempt);
        return rows;
      });
    let withdrawal: Promise<any> | undefined;
    try {
      await drainAgentRpcReports({
        reportRpcTurnFailure: async (opts: any) => {
          sent.push(opts);
          return {} as any;
        },
      } as any);
    } finally {
      spy.mockRestore();
    }
    expect(await withdrawal).toMatchObject({ outcome: "accepted" });
    expect(sent).toHaveLength(0);
  });

  it("a rejected withdrawal puts the report back only while its turn still waits", async () => {
    const { attempt, held } = heldChain();
    // Its turn started just as the withdrawal looked: it reports for
    // itself, so the old "held until" report stays gone.
    const turn = require("../agent-rpc-turn");
    const real = turn.agentRpcWithdrawable;
    const spy = jest
      .spyOn(turn, "agentRpcWithdrawable")
      .mockImplementationOnce((...args: any[]) => {
        const found = real(...args);
        set(held.op_id, { state: "running", started_at: Date.now() });
        return found;
      });
    try {
      expect(await withdraw(attempt)).toMatchObject({ outcome: "rejected" });
    } finally {
      spy.mockRestore();
    }
    expect(listDueAgentRpcReports(Date.now() + 1)).toHaveLength(0);
  });

  it("a taken report goes back only while the held turn is queued", () => {
    const { held } = heldChain();
    const first = getAcpJobByOpId(held.op_id)!.recovery_parent_op_id!;
    const taken = takeAgentRpcReportByOpId(`${first}:held`);
    expect(taken).toMatchObject({ op_id: `${first}:held` });
    set(held.op_id, { state: "completed", finished_at: Date.now() });
    expect(restoreAgentRpcReport(taken as any, [first, held.op_id])).toBe(
      false,
    );
    set(held.op_id, { state: "queued", finished_at: null });
    expect(restoreAgentRpcReport(taken as any, [first, held.op_id])).toBe(true);
    expect(listDueAgentRpcReports(Date.now() + 1)).toHaveLength(1);
  });
});
