/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A person's Stop also counts for a turn that was cut off: its worker was lost,
// or its project restarted. Such a turn is continued by itself, but not after
// that. Real jobs, leases and workers; only the chat file is faked.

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
} from "../../sqlite/acp-jobs";
import { listPendingAcpInterrupts } from "../../sqlite/acp-interrupts";
import { listPendingAcpSteers } from "../../sqlite/acp-steers";
import {
  listRunningAcpTurnLeases,
  startAcpTurnLease,
} from "../../sqlite/acp-turns";
import { getAcpWorker, upsertAcpWorker } from "../../sqlite/acp-workers";
import { listDueAgentRpcReports } from "../../sqlite/agent-rpc-reports";
import {
  acpTestInternals,
  configureAcpDetachedWorkerRunning,
  fenceAcpProjectAfterStop,
  processAcpProjectFenceIntents,
  recoverOrphanedAcpTurns,
  recoverOrphanedRunningAcpJobsWithoutLease,
  releaseAcpProjectFenceResumesAfterStart,
} from "../index";

jest.mock("@cocalc/conat/hub/call-hub", () => ({
  __esModule: true,
  default: jest.fn(async () => undefined),
}));
jest.mock("@cocalc/ai/acp", () => ({
  getCodexProjectSpawner: () => ({}),
  assertSameTurnPrincipal:
    jest.requireActual("@cocalc/ai/acp").assertSameTurnPrincipal,
  CODEX_ACP_RECOVERY_ERROR_CODE: { harnessKilled: "acp_harness_killed" },
  CodexAcpAgent: class {},
  EchoAgent: class {},
}));
jest.mock("@cocalc/conat/ai/acp/server", () => ({ init: async () => {} }));
jest.mock("@cocalc/chat/server", () => ({
  acquireChatSyncDB: jest.fn(),
  releaseChatSyncDB: jest.fn(),
}));

const client = {} as ConatClient;
const acquire = jest.mocked(chatServer.acquireChatSyncDB);
const PROJECT = "00000000-1000-4000-8000-000000000000";
const THREAD = "thread-1";
const SESSION = "session-1";
const DEAD = "worker-dead";
const LIVE = "worker-live";
// (above the largest process number that Linux gives out)
const NO_PROCESS = 2 ** 22 + 1;

// the chat's rows; nothing is written to the file until it is saved
let rows: any[];
let onSave: (() => Promise<void> | void) | undefined;

function chat() {
  const matching = (where: any = {}) =>
    rows.filter((row) =>
      Object.entries(where).every(([key, value]) => row[key] === value),
    );
  return {
    isReady: () => true,
    get: matching,
    get_one: (where: any) => matching(where)[0],
    set: (value: any) => {
      const i = rows.findIndex((row) =>
        row.message_id && value.message_id
          ? row.message_id === value.message_id
          : ["event", "date", "sender_id"].every(
              (key) => row[key] === value[key],
            ),
      );
      if (i >= 0) rows[i] = { ...rows[i], ...value };
      else rows.push({ ...value });
    },
    commit: () => {},
    save: async () => await onSave?.(),
    close: async () => {},
  } as any;
}

beforeAll(() => {
  closeAcpDatabase();
  initAcpDatabase({ filename: ":memory:" });
  // (these create their tables)
  listQueuedAcpJobs();
  listRunningAcpTurnLeases();
  listPendingAcpSteers();
  listDueAgentRpcReports(Date.now());
  getAcpWorker("none");
  listPendingAcpInterrupts();
  acpTestInternals.initializeAcpRuntime({
    sync: { akv: () => ({}) },
  } as unknown as ConatClient);
  configureAcpDetachedWorkerRunning((async () => {}) as any);
});

beforeEach(() => {
  for (const table of [
    "acp_jobs",
    "acp_turns",
    "acp_workers",
    "acp_interrupts",
  ]) {
    getAcpDatabase().prepare(`DELETE FROM ${table}`).run();
  }
  rows = [];
  onSave = undefined;
  acquire.mockReset().mockImplementation(async () => chat());
  worker(DEAD, NO_PROCESS, Date.now() - 60_000);
  worker(LIVE, process.pid, Date.now());
});

afterEach(() => acpTestInternals.cancelDelayedAcpQueueWake());

afterAll(() => {
  configureAcpDetachedWorkerRunning(undefined);
  closeAcpDatabase();
});

function worker(worker_id: string, pid: number, last_heartbeat_at: number) {
  upsertAcpWorker({
    worker_id,
    host_id: "host",
    bundle_version: "1",
    bundle_path: "/bundle",
    pid,
    state: "active",
    started_at: last_heartbeat_at - 1000,
    last_heartbeat_at,
    last_seen_running_jobs: 0,
    last_queue_progress_at: last_heartbeat_at,
  } as any);
}

/** Begins the thread's next queued turn, as a worker does. */
function begin(thread_id: string, worker_id: string, session_id?: string) {
  const job = claimNextQueuedAcpJobForThread({
    project_id: PROJECT,
    path: "a.chat",
    thread_id,
    worker_id,
  })!;
  startAcpTurnLease({
    context: {
      project_id: PROJECT,
      path: "a.chat",
      thread_id,
      message_id: job.assistant_message_id,
      message_date: job.assistant_message_date,
      sender_id: "agent",
    } as any,
    owner_instance_id: worker_id,
    session_id,
    pid: getAcpWorker(worker_id)!.pid!,
    approver_account_id: job.account_id!,
  });
  const syncdb = chat();
  syncdb.set({
    event: "chat",
    date: job.assistant_message_date,
    sender_id: "agent",
    message_id: job.assistant_message_id,
    thread_id,
    generating: true,
    history: [{ content: "Working on it" }],
  });
  rows = rows.filter(
    (row) => row.event !== "chat-thread-state" || row.thread_id !== thread_id,
  );
  rows.push({
    event: "chat-thread-state",
    date: "1970-01-01T00:00:00.000Z",
    sender_id: "__thread_state__",
    thread_id,
    state: "running",
    active_message_id: job.assistant_message_id,
  });
  return job;
}

/** The turn's last sign of life was a minute ago. */
function aMinuteAgo(op_id: string) {
  const ago = Date.now() - 60_000;
  const db = getAcpDatabase();
  db.prepare(
    "UPDATE acp_turns SET started_at=?, heartbeat_at=? WHERE message_id=?",
  ).run(ago, ago, op_id);
  db.prepare("UPDATE acp_jobs SET started_at=? WHERE op_id=?").run(ago, op_id);
  return getAcpJobByOpId(op_id)!;
}

function send(name = "1", thread_id = THREAD) {
  enqueueAcpJob({
    project_id: PROJECT,
    account_id: "00000000-1000-4000-8000-000000000001",
    session_id: SESSION,
    prompt: "test",
    config: { workingDirectory: "/tmp" },
    chat: {
      project_id: PROJECT,
      path: "a.chat",
      thread_id,
      parent_message_id: `user-${name}`,
      message_id: `turn-${name}`,
      message_date: `2026-03-16T00:00:0${name}.000Z`,
      sender_id: "agent",
    },
  } as any);
}

/** A turn of the chat that was running when its worker was lost. */
function lostTurn(name = "1", session_id: string | undefined = SESSION) {
  send(name);
  return aMinuteAgo(begin(THREAD, DEAD, session_id).op_id);
}

/** What the page sends. Its Interrupt gives the agent's session as the thread,
 * in both places; the Stop of a waiting message gives the chat's. */
const stop = async (
  message_id: string | undefined,
  thread_id = SESSION,
  expected_session_id?: string,
) =>
  await acpTestInternals.handleInterruptRequest({
    project_id: PROJECT,
    account_id: "00000000-1000-4000-8000-000000000001",
    threadId: thread_id,
    chat: {
      project_id: PROJECT,
      path: "a.chat",
      sender_id: "agent",
      message_date: "2026-03-16T00:00:01.000Z",
      message_id,
      thread_id,
    },
    expected_message_id: message_id,
    expected_session_id,
  } as any);

const cleanUp = async () =>
  await recoverOrphanedAcpTurns(client, {
    liveOwnerIds: new Set([LIVE]),
    recoveryReason: "ACP worker stopped unexpectedly",
    autoResume: true,
  });

/** The next one who opens the chat waits until it is let in. */
function nextChatWaits() {
  let letIn!: () => void;
  const opened = new Promise<void>((resolve) => (letIn = resolve));
  let isWaiting!: () => void;
  const waiting = new Promise<void>((resolve) => (isWaiting = resolve));
  acquire.mockImplementationOnce(async () => {
    isWaiting();
    await opened;
    return chat();
  });
  return { waiting, letIn };
}

const continuations = (op_id: string) =>
  listAcpJobsByRecoveryParent({ recovery_parent_op_id: op_id });
const message = (message_id: string) =>
  rows.find((row) => row.event === "chat" && row.message_id === message_id);
const STOPPED = { ok: true, state: "interrupted" };
const QUEUED = { ok: true, state: "queued" };
const STALE = { ok: false, state: "stale" };
const queued = () => listQueuedAcpJobs().map(({ op_id }) => op_id);

function expectStopped(op_id: string) {
  expect(getAcpJobByOpId(op_id)).toMatchObject({
    state: "interrupted",
    recovery_code: null,
  });
  expect(listRunningAcpTurnLeases()).toHaveLength(0);
  expect(message(op_id)).toMatchObject({ generating: false });
  expect(queued()).toEqual([]);
}

describe("a Stop of a turn whose worker was lost", () => {
  it.each([
    ["the page's Interrupt", "turn-1", SESSION, SESSION],
    ["the same before the turn has a session", "turn-1", SESSION, undefined],
    ["one with the chat's thread", "turn-1", THREAD, SESSION],
    ["one for whatever runs", undefined, THREAD, SESSION],
  ])(
    "before it is cleaned up, %s: it isn't continued",
    async (_, message_id, thread_id, session_id) => {
      const job = lostTurn("1", session_id);
      if (session_id == null)
        getAcpDatabase().prepare("UPDATE acp_turns SET session_id=NULL").run();
      expect(await stop(message_id, thread_id)).toMatchObject({ ok: true });
      await cleanUp();
      expect(continuations(job.op_id)).toEqual([]);
      expectStopped(job.op_id);
      expect(message(job.op_id)).toMatchObject({
        acp_interrupted_text: "Conversation interrupted.",
        acp_interrupted_reason: "interrupt",
      });
    },
  );

  it("while it waits for the chat: it isn't continued", async () => {
    const job = lostTurn();
    const { waiting, letIn } = nextChatWaits();
    const late = cleanUp();
    await waiting;
    expect(await stop(job.op_id)).toMatchObject(QUEUED);
    letIn();
    await late;
    expect(continuations(job.op_id)).toEqual([]);
    expectStopped(job.op_id);
  });

  it("after it ended, before its continuation is queued: none is", async () => {
    const job = lostTurn();
    let answer: any;
    onSave = async () => {
      if (getAcpJobByOpId(job.op_id)?.state !== "interrupted") return;
      onSave = undefined;
      answer = await stop(job.op_id);
    };
    await cleanUp();
    expect(answer).toMatchObject(STOPPED);
    expect(continuations(job.op_id)).toEqual([]);
    expectStopped(job.op_id);
    // the message that announced it says so
    expect(JSON.stringify(rows)).toContain("stopped before it resumed");
  });

  it.each(["the turn", "the message that waits", "its reply"])(
    "while its continuation waits, with the id of %s: it never runs",
    async (which) => {
      const job = lostTurn();
      await cleanUp();
      const [next] = continuations(job.op_id);
      expect(queued()).toEqual([next.op_id]);
      const [id, thread_id] = {
        "the turn": [job.op_id, SESSION],
        "the message that waits": [next.user_message_id, THREAD],
        "its reply": [next.op_id, SESSION],
      }[which]!;
      expect(await stop(id, thread_id)).toMatchObject(STOPPED);
      expect(getAcpJobByOpId(next.op_id)?.state).toBe("canceled");
      expectStopped(job.op_id);
      expect(JSON.stringify(message(next.user_message_id))).toContain(
        "stopped before it resumed",
      );
      expect(await stop(id, thread_id)).toMatchObject(STALE);
    },
  );

  it("while the chat is told that its continuation waits: it doesn't say so", async () => {
    const job = lostTurn();
    onSave = async () => {
      const [next] = continuations(job.op_id);
      if (!next) return;
      onSave = undefined;
      expect(await stop(job.op_id)).toMatchObject(STOPPED);
    };
    await cleanUp();
    const [next] = continuations(job.op_id);
    expect(next.state).toBe("canceled");
    expect(message(next.user_message_id).acp_state).not.toBe("queued");
    expectStopped(job.op_id);
  });

  it("isn't said to be done while its worker may be there, and counts later", async () => {
    send();
    const job = begin(THREAD, LIVE, SESSION);
    expect(await stop(job.op_id)).toMatchObject(QUEUED);
    expect(listPendingAcpInterrupts()).toMatchObject([
      { expected_message_id: job.op_id },
    ]);
    await cleanUp();
    expect(getAcpJobByOpId(job.op_id)?.state).toBe("running");
    expect(message(job.op_id)).toMatchObject({ generating: true });
    // now its worker is lost
    const db = getAcpDatabase();
    db.prepare("UPDATE acp_turns SET owner_instance_id=?").run(DEAD);
    db.prepare("UPDATE acp_jobs SET worker_id=?").run(DEAD);
    await cleanUp();
    expect(continuations(job.op_id)).toEqual([]);
    expectStopped(job.op_id);
  });

  it("doesn't count for the chat's next turn", async () => {
    const first = lostTurn("1");
    await stop(first.op_id);
    await cleanUp();
    const second = lostTurn("2");
    // pressed again, on a page that is behind
    expect(await stop(first.op_id)).toMatchObject(STALE);
    await cleanUp();
    expect(continuations(first.op_id)).toEqual([]);
    expect(queued()).toEqual([continuations(second.op_id)[0].op_id]);
  });

  it("doesn't count for the continuation of its continuation", async () => {
    const job = lostTurn();
    await cleanUp();
    const next = aMinuteAgo(begin(THREAD, DEAD, SESSION).op_id);
    expect(next.recovery_parent_op_id).toBe(job.op_id);
    expect(await stop(job.op_id)).toMatchObject(STALE);
    expect(getAcpJobByOpId(next.op_id)?.stop_asked_at).toBeNull();
    await cleanUp();
    const [last] = continuations(next.op_id);
    expect(await stop(job.op_id)).toMatchObject(STALE);
    expect(queued()).toEqual([last.op_id]);
  });

  it.each([THREAD, SESSION])(
    "for another session, sent with %s: does nothing",
    async (thread_id) => {
      const job = lostTurn();
      expect(await stop(job.op_id, thread_id, "other")).toMatchObject(STALE);
      expect(getAcpJobByOpId(job.op_id)?.stop_asked_at).toBeNull();
      expect(listPendingAcpInterrupts()).toEqual([]);
      await cleanUp();
      const [next] = continuations(job.op_id);
      expect(await stop(job.op_id, thread_id, "other")).toMatchObject(STALE);
      expect(queued()).toEqual([next.op_id]);
      expect(await stop(job.op_id, thread_id, SESSION)).toMatchObject(STOPPED);
      expect(queued()).toEqual([]);
    },
  );

  it("before it had begun its turn: it isn't run again", async () => {
    send();
    const { op_id } = claimNextQueuedAcpJobForThread({
      project_id: PROJECT,
      path: "a.chat",
      thread_id: THREAD,
      worker_id: DEAD,
    })!;
    aMinuteAgo(op_id);
    await stop(undefined, THREAD);
    await recoverOrphanedRunningAcpJobsWithoutLease({ client, graceMs: 0 });
    expect(getAcpJobByOpId(op_id)?.state).toBe("interrupted");
    expect(queued()).toEqual([]);
  });

  it("the same, while the clean-up waits for the chat of another one", async () => {
    const jobs = ["thread-1", "thread-2"].map((thread_id, i) => {
      send(`${i + 1}`, thread_id);
      return aMinuteAgo(
        claimNextQueuedAcpJobForThread({
          project_id: PROJECT,
          path: "a.chat",
          thread_id,
          worker_id: DEAD,
        })!.op_id,
      );
    });
    const { waiting, letIn } = nextChatWaits();
    const late = recoverOrphanedRunningAcpJobsWithoutLease({
      client,
      graceMs: 0,
    });
    await waiting;
    const [first] = queued();
    const second = jobs.find(({ op_id }) => op_id !== first)!;
    expect(getAcpJobByOpId(second.op_id)?.state).toBe("running");
    await stop(undefined, second.thread_id);
    letIn();
    await late;
    expect(getAcpJobByOpId(second.op_id)?.state).toBe("interrupted");
    expect(queued()).toEqual([first]);
  });
});

describe("a Stop of a turn that the project's restart cut off", () => {
  const restart = async () =>
    await fenceAcpProjectAfterStop({ project_id: PROJECT, resume: true });
  async function runsAgain() {
    await processAcpProjectFenceIntents(client);
    releaseAcpProjectFenceResumesAfterStart(PROJECT);
    await processAcpProjectFenceIntents(client);
  }

  it("before the project runs again: it isn't resumed", async () => {
    const job = lostTurn();
    await restart();
    expect(await stop(job.op_id)).toMatchObject(STOPPED);
    await runsAgain();
    expect(continuations(job.op_id)).toEqual([]);
    expectStopped(job.op_id);
  });

  it("while its continuation waits: it never runs", async () => {
    const job = lostTurn();
    await restart();
    await runsAgain();
    const [next] = continuations(job.op_id);
    expect(queued()).toEqual([next.op_id]);
    expect(await stop(job.op_id)).toMatchObject(STOPPED);
    expect(getAcpJobByOpId(next.op_id)?.state).toBe("canceled");
    expect(queued()).toEqual([]);
  });

  it("doesn't stop a newer one", async () => {
    const job = lostTurn();
    await restart();
    await runsAgain();
    const next = begin(THREAD, LIVE, SESSION);
    await restart();
    expect(await stop(job.op_id)).toMatchObject(STALE);
    await runsAgain();
    const [last] = continuations(next.op_id);
    expect(await stop(job.op_id)).toMatchObject(STALE);
    expect(queued()).toEqual([last.op_id]);
  });
});
