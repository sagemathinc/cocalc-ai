/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A person's Stop of a turn that is held (for a usage limit or a sign-in), at
// each moment: it isn't resumed, its chat says so, and the agent that sent its
// message is told once. Real jobs, leases and reports; only the chat file and
// the subscriptions of Auto are faked.

import { randomUUID } from "node:crypto";
import type { Client as ConatClient } from "@cocalc/conat/core/client";
import * as chatServer from "@cocalc/chat/server";
import {
  closeAcpDatabase,
  getAcpDatabase,
  initAcpDatabase,
} from "../../sqlite/acp-database";
import {
  cancelQueuedAcpJobForControl,
  claimNextQueuedAcpJobForThread,
  decodeAcpJobRequest,
  enqueueAcpJob,
  enqueueAcpJobCancelingQueuedRecoveries,
  getAcpJobByOpId,
  listAcpJobsByRecoveryParent,
  listQueuedAcpJobs,
  resendCanceledAcpJob,
  setAcpJobState,
} from "../../sqlite/acp-jobs";
import {
  closeSessionTurn,
  getSessionOpenTurn,
  setSessionOpenTurn,
} from "../../sqlite/acp-session-open-turns";
import { listDueAgentRpcReports } from "../../sqlite/agent-rpc-reports";
import * as turns from "../../sqlite/acp-turns";
import { setClaudePoolPicker } from "../claude-pool";
import { acpTestInternals, withdrawAgentMessageTurn } from "../index";

jest.mock("@cocalc/chat/server", () => ({
  acquireChatSyncDB: jest.fn(),
  releaseChatSyncDB: jest.fn(async () => {}),
}));

const ACCOUNT = "00000000-1000-4000-8000-000000000001";
const PROJECT = "00000000-1000-4000-8000-000000000000";
const NETWORK = "88888888-8888-4888-8888-888888888888";
const PATH = "/tmp/stop-held-turn.chat";
const THREAD = "thread-1";
const SESSION = "claude-session";
const A = "aaaaaaaa-1111-4111-8111-111111111111";
const B = "bbbbbbbb-1111-4111-8111-111111111111";
const HOLD = "cocalc-hold";
const STOPPED =
  "System recovery canceled: this conversation was stopped before it resumed.";
const sender = {
  project_id: "11111111-1111-4111-8111-111111111111",
  agent_id: "22222222-2222-4222-8222-222222222222",
};
const target = {
  project_id: PROJECT,
  agent_id: "44444444-4444-4444-8444-444444444444",
};
const client = { sync: { akv: () => ({}) } } as unknown as ConatClient;
const acquire = jest.mocked(chatServer.acquireChatSyncDB);

let rows: any[];
const has = (where: any) => (row: any) =>
  Object.entries(where ?? {}).every(([k, v]) => row[k] === v);
const chat = (): any => ({
  isReady: () => true,
  get: (where?: any) => rows.filter(has(where)),
  get_one: (where: any) => rows.find(has(where)),
  set: (val: any) => {
    const old = rows.find(
      has(
        val.message_id
          ? { message_id: val.message_id }
          : { event: val.event, date: val.date, sender_id: val.sender_id },
      ),
    );
    if (old) Object.assign(old, val);
    else rows.push({ ...val });
  },
  commit: () => {},
  save: async () => {},
  close: async () => {},
});
const texts = () => rows.map((row) => row.history?.[0]?.content);

const KINDS = {
  "usage limit hold": {
    kind: "limit",
    scope: "credential",
    resets_at: Date.now() + 3_600_000,
  },
  "sign-in hold": { kind: "sign-in", credential_id: A },
  "sign-in refused, moved": { kind: "sign-in", credential_id: A },
} as const;
type Kind = keyof typeof KINDS;

let attempt_id: string;

/** Another agent's message, whose turn runs. */
function runs(
  kind: Kind,
  { session_id = SESSION, lease = true, codex = false } = {},
) {
  const message_id = randomUUID();
  const context = {
    project_id: PROJECT,
    path: PATH,
    thread_id: THREAD,
    parent_message_id: randomUUID(),
    message_id,
    message_date: new Date().toISOString(),
    sender_id: "agent",
  };
  enqueueAcpJob({
    project_id: PROJECT,
    account_id: ACCOUNT,
    session_id: session_id || undefined,
    prompt: "hi",
    ...(codex
      ? { config: { workingDirectory: "/tmp" } }
      : {
          runtime: { version: 1, kind: "acp", profile: { id: "claude-code" } },
          harness_credential: {
            version: 1,
            provider: "anthropic",
            mode: "account-subscription",
            credentialId: A,
          },
        }),
    ...(kind === "sign-in refused, moved" ? { harness_pool: {} } : {}),
    chat: {
      ...context,
      agent_message: true,
      agent_rpc_execution: {
        version: 3,
        source: sender,
        target,
        target_path: PATH,
        target_thread_id: THREAD,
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
  claimNextQueuedAcpJobForThread({
    project_id: PROJECT,
    path: PATH,
    thread_id: THREAD,
    worker_id: "worker",
    worker_bundle_version: "v",
  });
  if (lease) {
    turns.startAcpTurnLease({
      context: context as any,
      session_id: SESSION,
      owner_instance_id: "worker",
      pid: 1,
      approver_account_id: ACCOUNT,
    });
    setSessionOpenTurn(SESSION, "open");
  }
  return message_id;
}

/** It fails in a way that is held. Its agent leaves its session's mark. */
function ends(op_id: string, kind: Kind) {
  turns.finalizeAcpTurnLease({
    key: {
      project_id: PROJECT,
      path: PATH,
      message_date: getAcpJobByOpId(op_id)!.assistant_message_date,
    },
    owner_instance_id: "worker",
    state: "error",
  });
  setAcpJobState({
    op_id,
    state: "error",
    error: "refused",
    recovery_code: HOLD,
    outcome: {
      version: 1,
      state: "failed",
      failure: KINDS[kind],
      tool_ran: true,
    } as any,
  });
}

/** Queues what is held, and reports it. */
const poll = async () =>
  await acpTestInternals.recoverPendingFailureRecoveryIntents({ client });
const continuations = (op_id: string) =>
  listAcpJobsByRecoveryParent({ recovery_parent_op_id: op_id });
const reports = () =>
  listDueAgentRpcReports(Date.now() + 3_600_000).map(({ report }) => report);
/** Its owner, for a control on a waiting message. */
const owned = ({ user_message_id }: { user_message_id: string }) => ({
  project_id: PROJECT,
  account_id: ACCOUNT,
  path: PATH,
  thread_id: THREAD,
  user_message_id,
});
/** As the page's Cancel. */
const cancel = async (waiting: { user_message_id: string }) =>
  await acpTestInternals.handleAcpControlRequest({
    ...owned(waiting),
    action: "cancel",
  } as any);
/** A person's next message, which replaces what waits to resume. */
const newerMessage = () => {
  const { canceled } = enqueueAcpJobCancelingQueuedRecoveries({
    project_id: PROJECT,
    account_id: ACCOUNT,
    session_id: SESSION,
    prompt: "something else",
    chat: {
      project_id: PROJECT,
      path: PATH,
      thread_id: THREAD,
      parent_message_id: randomUUID(),
      message_id: randomUUID(),
      message_date: new Date().toISOString(),
      sender_id: "agent",
    },
  } as any);
  for (const job of canceled) acpTestInternals.reportSupersededRecovery(job);
  return canceled;
};
/** As the page's Interrupt: the agent's session as the thread. */
const stop = async (
  message_id: string,
  thread_id = SESSION,
  expected_session_id?: string,
) =>
  await acpTestInternals.handleInterruptRequest({
    project_id: PROJECT,
    account_id: ACCOUNT,
    threadId: thread_id,
    chat: {
      project_id: PROJECT,
      path: PATH,
      sender_id: "agent",
      message_date: getAcpJobByOpId(message_id)?.assistant_message_date ?? "",
      message_id,
      thread_id,
    },
    expected_message_id: message_id,
    expected_session_id,
  } as any);

beforeAll(() => {
  closeAcpDatabase();
  initAcpDatabase({ filename: ":memory:" });
  turns.ensureAcpTurnsSchema();
  listQueuedAcpJobs();
  reports();
  acpTestInternals.initializeAcpRuntime(client);
});
beforeEach(() => {
  rows = [];
  attempt_id = randomUUID();
  for (const table of ["acp_jobs", "acp_turns", "acp_agent_rpc_reports"])
    getAcpDatabase().prepare(`DELETE FROM ${table}`).run();
  closeSessionTurn(SESSION);
  acquire.mockReset().mockImplementation(async () => chat());
  setClaudePoolPicker(async () => ({ credential_id: B }) as any);
});
afterAll(() => {
  acpTestInternals.cancelDelayedAcpQueueWake();
  setClaudePoolPicker();
  closeAcpDatabase();
});

describe.each(Object.keys(KINDS) as Kind[])("a Stop: %s", (kind) => {
  /** Not resumed, now or later; the sender hears it once, and it is final. */
  const expectStopped = async (op_id: string, report: object) => {
    await poll();
    for (const next of continuations(op_id))
      expect(next.state).toBe("canceled");
    expect(listQueuedAcpJobs()).toEqual([]);
    expect(getAcpJobByOpId(op_id)?.recovery_code ?? null).toBeNull();
    expect(getSessionOpenTurn(SESSION)).toBe("stopped");
    expect(reports()).toHaveLength(1);
    expect(reports()[0]).toMatchObject({ attempt_id, ...report });
    expect(reports()[0].phase).toBeUndefined();
  };
  const BY_PERSON = { kind: "stopped", tool_ran: true };

  it.each(["the turn", "the waiting message"])(
    "while it waits, with the id of %s",
    async (which) => {
      const op_id = runs(kind);
      ends(op_id, kind);
      await poll();
      const [waiting] = continuations(op_id);
      expect(waiting).toMatchObject({ state: "queued", recovery_reason: kind });
      // (one that goes on now isn't reported as held)
      expect(reports().map(({ phase }) => phase)).toEqual(
        waiting.available_at ? ["held"] : [],
      );
      expect(await stop(randomUUID())).toMatchObject({ state: "stale" });
      expect(getAcpJobByOpId(waiting.op_id)?.state).toBe("queued");
      expect(
        which === "the turn"
          ? await stop(op_id)
          : await stop(waiting.user_message_id, THREAD),
      ).toMatchObject({ ok: true, state: "interrupted" });
      expect(texts()).toEqual([STOPPED]);
      await expectStopped(op_id, BY_PERSON);
    },
  );

  it("after it ended, before anything is queued", async () => {
    const op_id = runs(kind);
    ends(op_id, kind);
    expect(await stop(op_id)).toMatchObject({ ok: true, state: "interrupted" });
    await expectStopped(op_id, BY_PERSON);
    expect(continuations(op_id)).toEqual([]);
  });

  it("while it is being queued", async () => {
    const op_id = runs(kind);
    ends(op_id, kind);
    let stopped: any;
    // (its line in the chat is written before it is queued)
    acquire.mockImplementationOnce(async () => {
      stopped = await stop(op_id);
      return chat();
    });
    await poll();
    expect(stopped).toMatchObject({ ok: true, state: "interrupted" });
    expect(texts()).toEqual([STOPPED]);
    await expectStopped(op_id, BY_PERSON);
    expect(continuations(op_id)).toEqual([]);
  });

  /** Queued and reported, but its worker hasn't cleared the intent yet. */
  const almostDone = async () => {
    const op_id = runs(kind);
    ends(op_id, kind);
    await poll();
    getAcpDatabase()
      .prepare("UPDATE acp_jobs SET recovery_code = ? WHERE op_id = ?")
      .run(HOLD, op_id);
    return { op_id, waiting: continuations(op_id)[0] };
  };

  it.each(["the turn", "the waiting message", "its reply"])(
    "when it is queued, but its worker isn't done yet, with the id of %s",
    async (which) => {
      const { op_id, waiting } = await almostDone();
      expect(
        which === "the turn"
          ? await stop(op_id)
          : await stop(
              which === "its reply" ? waiting.op_id : waiting.user_message_id,
              THREAD,
            ),
      ).toMatchObject({ ok: true, state: "interrupted" });
      // (before anyone looks at it again)
      expect(getAcpJobByOpId(op_id)?.recovery_code ?? null).toBeNull();
      await expectStopped(op_id, BY_PERSON);
    },
  );

  it("a canceled waiting message isn't reported as held after that", async () => {
    const { op_id, waiting } = await almostDone();
    expect(await cancel(waiting)).toMatchObject({
      ok: true,
      state: "canceled",
    });
    // (before anyone looks at it again)
    expect(getAcpJobByOpId(op_id)?.recovery_code ?? null).toBeNull();
    await expectStopped(op_id, { kind: "canceled" });
  });

  /** Its continuation is in the queue, but the caller that queued it still
   * writes that into the chat, and hasn't reported the hold: then `act`. */
  const justQueued = async (
    act: (waiting: any) => unknown,
  ): Promise<{ op_id: string; waiting: any; intent: unknown }> => {
    const op_id = runs(kind);
    ends(op_id, kind);
    let waiting: any;
    let intent: unknown;
    // (the poll would catch it)
    let failed: unknown;
    acquire.mockImplementation(async () => {
      const [next] = continuations(op_id);
      if (next && !waiting) {
        waiting = next;
        try {
          expect(getAcpJobByOpId(op_id)?.recovery_code).toBe(HOLD);
          await act(next);
          intent = getAcpJobByOpId(op_id)?.recovery_code;
        } catch (err) {
          failed = err;
        }
      }
      return chat();
    });
    await poll();
    if (failed) throw failed;
    expect(waiting).toMatchObject({ state: "queued", recovery_reason: kind });
    return { op_id, waiting, intent };
  };
  /** One report, and it is the last one: also after another poll. */
  const expectOneReport = async (report: object) => {
    for (let polls = 0; polls < 2; polls++) {
      expect(reports()).toHaveLength(1);
      expect(reports()[0]).toMatchObject({ attempt_id, ...report });
      expect(reports()[0].phase).toBeUndefined();
      await poll();
    }
  };

  it("canceled just after it was queued: reported once", async () => {
    const { op_id, intent } = await justQueued(async (waiting) => {
      expect(await cancel(waiting)).toMatchObject({ state: "canceled" });
    });
    await expectOneReport({ kind: "canceled" });
    expect(intent).toBeNull();
    await expectStopped(op_id, { kind: "canceled" });
  });

  it("replaced by a newer message just after it was queued: reported once", async () => {
    const { waiting, intent } = await justQueued((waiting) => {
      expect(newerMessage().map(({ op_id }) => op_id)).toEqual([waiting.op_id]);
    });
    await expectOneReport({ kind: "superseded" });
    expect(intent).toBeNull();
    expect(getAcpJobByOpId(waiting.op_id)?.state).toBe("canceled");
    expect(listQueuedAcpJobs()).toHaveLength(1);
  });

  it("canceled just after it was queued, by a program that leaves the intent", async () => {
    // (an earlier version, while a host changes to this one)
    const { waiting } = await justQueued(({ op_id }) =>
      setAcpJobState({ op_id, state: "canceled" }),
    );
    expect(getAcpJobByOpId(waiting.op_id)?.state).toBe("canceled");
    expect(reports()).toEqual([]);
  });

  it("sent now just after it was queued: it runs, and is reported once", async () => {
    const { waiting, intent } = await justQueued((waiting) => {
      expect(cancelQueuedAcpJobForControl(owned(waiting)).canceled).toBe(true);
      expect(
        resendCanceledAcpJob({
          ...owned(waiting),
          onlyCanceledOpId: waiting.op_id,
        })?.state,
      ).toBe("queued");
    });
    expect(reports()).toEqual([]);
    // (it was only taken out for a moment)
    expect(intent).toBe(HOLD);
    const next = claimNextQueuedAcpJobForThread({
      project_id: PROJECT,
      path: PATH,
      thread_id: THREAD,
      worker_id: "worker",
      worker_bundle_version: "v",
    })!;
    expect(next.op_id).toBe(waiting.op_id);
    const outcome = { version: 1, state: "canceled", by: "person" } as any;
    setAcpJobState({ op_id: next.op_id, state: "canceled", outcome });
    acpTestInternals.reportFailedAgentMessageTurn(
      getAcpJobByOpId(next.op_id)!,
      decodeAcpJobRequest(next),
      undefined,
      outcome,
    );
    await expectOneReport({ kind: "stopped" });
  });

  it.each(["still waits", "runs already"])(
    "a cancel that takes nothing leaves the hold: it %s",
    async (which) => {
      const { op_id, waiting } = await almostDone();
      const before = reports().length;
      if (which === "still waits")
        expect(await cancel({ user_message_id: randomUUID() })).toMatchObject({
          ok: false,
          state: "missing",
        });
      else {
        setAcpJobState({ op_id: waiting.op_id, state: "running" });
        expect(await cancel(waiting)).toMatchObject({
          ok: false,
          state: "running",
        });
      }
      expect(getAcpJobByOpId(op_id)?.recovery_code).toBe(HOLD);
      expect(reports()).toHaveLength(before);
    },
  );

  it("nobody stops it, and two queue it at the same time: it waits", async () => {
    const op_id = runs(kind);
    ends(op_id, kind);
    // (the second one, while the first one writes its line in the chat)
    acquire.mockImplementationOnce(async () => {
      await poll();
      return chat();
    });
    await poll();
    const [waiting, ...more] = continuations(op_id);
    expect(more).toEqual([]);
    expect(waiting.state).toBe("queued");
    expect(texts()).toHaveLength(1);
    expect(texts()[0]).not.toContain("System recovery canceled");
  });

  it("two queue it at the same time, and it is stopped before the second one writes", async () => {
    const op_id = runs(kind);
    ends(op_id, kind);
    acquire.mockImplementationOnce(async () => {
      await poll();
      await stop(op_id);
      return chat();
    });
    await poll();
    expect(texts()).toEqual([STOPPED]);
    await expectStopped(op_id, BY_PERSON);
  });

  it("while it still runs: then it is reported as it ended", async () => {
    const op_id = runs(kind);
    await stop(op_id);
    ends(op_id, kind);
    await expectStopped(op_id, { kind: KINDS[kind].kind });
    expect(continuations(op_id)).toEqual([]);
  });

  it("not if the sender withdraws it while it is being queued", async () => {
    const op_id = runs(kind);
    ends(op_id, kind);
    let withdrawn: any;
    acquire.mockImplementationOnce(async () => {
      withdrawn = await withdrawAgentMessageTurn(
        sender,
        { version: 3, attempt_id, agent_network_id: NETWORK, target } as any,
        ACCOUNT,
      );
      return chat();
    });
    await poll();
    expect(withdrawn).toMatchObject({ outcome: "accepted" });
    expect(continuations(op_id)).toEqual([]);
    expect(texts()).not.toContain(STOPPED);
    expect(reports()).toEqual([]);
    expect(getSessionOpenTurn(SESSION)).toBe("withdrawn");
  });
});

describe("a Stop of a turn that has just begun, and has no lease yet", () => {
  const asked = (op_id: string) => getAcpJobByOpId(op_id)?.stop_asked_at;

  it("doesn't count if it names another session (Codex)", async () => {
    const op_id = runs("usage limit hold", { lease: false, codex: true });
    for (const thread of [THREAD, SESSION])
      expect(await stop(op_id, thread, "other-session")).toMatchObject({
        ok: false,
        state: "stale",
      });
    expect(asked(op_id)).toBeNull();
    await stop(op_id, THREAD, SESSION);
    expect(asked(op_id)).toEqual(expect.any(Number));
  });

  it.each([
    ["Codex, its first turn", { codex: true, session_id: "" }],
    // Claude goes on in the thread's session, whatever it was sent with.
    ["Claude, sent in an earlier session", { session_id: "earlier-session" }],
  ])("counts if its session isn't known yet: %s", async (_, options) => {
    const op_id = runs("usage limit hold", { lease: false, ...options });
    await stop(op_id, THREAD, SESSION);
    expect(asked(op_id)).toEqual(expect.any(Number));
  });
});
