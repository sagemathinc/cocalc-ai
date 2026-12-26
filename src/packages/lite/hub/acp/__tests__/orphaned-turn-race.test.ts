/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The turn of a worker that is gone is ended by one other worker, while another
// one, the project's host or a person may be ending it too. Real jobs, leases
// and workers; only the chat file is faked, since it's what everybody waits for.

import type { Client as ConatClient } from "@cocalc/conat/core/client";
import * as chatServer from "@cocalc/chat/server";
import {
  closeAcpDatabase,
  getAcpDatabase,
  initAcpDatabase,
} from "../../sqlite/acp-database";
import {
  ACP_FENCE_INTENT_RESUME_PENDING,
  claimNextQueuedAcpJobForThread,
  enqueueAcpJob,
  getAcpJobByOpId,
  listAcpJobsByRecoveryParent,
  listQueuedAcpJobs,
  setAcpJobState,
} from "../../sqlite/acp-jobs";
import { listPendingAcpSteers } from "../../sqlite/acp-steers";
import {
  finalizeAcpTurnLease,
  getAcpTurnLease,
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
  releaseAcpProjectFenceResumesAfterStart,
  repairInterruptedAcpTurn,
} from "../index";
import { bootTimeMs, processStartTimeTicks } from "../worker-process";

const mockWarn = jest.fn();
jest.mock("@cocalc/backend/logger", () => {
  const logger = () => ({
    debug: () => {},
    info: () => {},
    warn: (...args: any[]) => mockWarn(...args),
    error: () => {},
    extend: logger,
  });
  return { __esModule: true, default: logger, getLogger: logger };
});
jest.mock("@cocalc/conat/hub/call-hub", () => ({
  __esModule: true,
  default: jest.fn(async () => undefined),
}));
jest.mock("@cocalc/ai/acp", () => ({
  getCodexProjectSpawner: () => ({}),
  assertSameTurnPrincipal:
    jest.requireActual("@cocalc/ai/acp").assertSameTurnPrincipal,
  CODEX_ACP_RECOVERY_ERROR_CODE: {},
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
  configureAcpDetachedWorkerRunning((async () => {}) as any);
});

beforeEach(() => {
  for (const table of ["acp_jobs", "acp_turns", "acp_workers"]) {
    getAcpDatabase().prepare(`DELETE FROM ${table}`).run();
  }
  rows = [];
  onSave = undefined;
  mockWarn.mockClear();
  acquire.mockReset().mockImplementation(async () => chat());
  worker(DEAD, NO_PROCESS, Date.now() - 60_000);
  worker(LIVE, process.pid, Date.now());
});

afterEach(() => acpTestInternals.cancelDelayedAcpQueueWake());

afterAll(() => {
  configureAcpDetachedWorkerRunning(undefined);
  closeAcpDatabase();
});

function worker(
  worker_id: string,
  pid: number,
  last_heartbeat_at: number,
  pid_start_time_ticks?: string,
) {
  upsertAcpWorker({
    worker_id,
    host_id: "host",
    bundle_version: "1",
    bundle_path: "/bundle",
    pid,
    pid_start_time_ticks,
    state: "active",
    started_at: last_heartbeat_at - 1000,
    last_heartbeat_at,
    last_seen_running_jobs: 0,
    last_queue_progress_at: last_heartbeat_at,
  } as any);
}

/** Begins the thread's next queued turn, as a worker does. */
function begin(thread_id: string, worker_id: string) {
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

/** A turn that was running when its worker was lost, a minute ago. */
function lostTurn(name = "1") {
  enqueueAcpJob({
    project_id: PROJECT,
    account_id: "00000000-1000-4000-8000-000000000001",
    session_id: `session-${name}`,
    prompt: "test",
    config: { workingDirectory: "/tmp" },
    chat: {
      project_id: PROJECT,
      path: "a.chat",
      thread_id: `thread-${name}`,
      parent_message_id: `user-${name}`,
      message_id: `turn-${name}`,
      message_date: `2026-03-16T00:00:0${name}.000Z`,
      sender_id: "agent",
    },
  } as any);
  const job = begin(`thread-${name}`, DEAD);
  const ago = Date.now() - 60_000;
  const db = getAcpDatabase();
  db.prepare(
    "UPDATE acp_turns SET started_at=?, heartbeat_at=? WHERE message_id=?",
  ).run(ago, ago, job.assistant_message_id);
  db.prepare("UPDATE acp_jobs SET started_at=? WHERE op_id=?").run(
    ago,
    job.op_id,
  );
  return getAcpJobByOpId(job.op_id)!;
}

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
const threadState = (thread_id: string) =>
  rows.find(
    (row) => row.event === "chat-thread-state" && row.thread_id === thread_id,
  );

function expectRunning(job: { op_id: string; thread_id: string }) {
  expect(getAcpJobByOpId(job.op_id)).toMatchObject({
    state: "running",
    worker_id: LIVE,
  });
  expect(
    listRunningAcpTurnLeases().filter((turn) => turn.message_id === job.op_id),
  ).toHaveLength(1);
  expect(message(job.op_id)).toMatchObject({ generating: true });
  expect(threadState(job.thread_id)).toMatchObject({
    state: "running",
    active_message_id: job.op_id,
  });
}

it("ends a lost turn and continues it once", async () => {
  const job = lostTurn();
  expect(await cleanUp()).toBe(1);
  expect(getAcpJobByOpId(job.op_id)?.state).toBe("interrupted");
  expect(listRunningAcpTurnLeases()).toHaveLength(0);
  expect(message(job.op_id)).toMatchObject({
    generating: false,
    acp_interrupted: true,
  });
  expect(continuations(job.op_id)).toHaveLength(1);
  expect(await cleanUp()).toBe(0);
  expect(continuations(job.op_id)).toHaveLength(1);
});

it("leaves the continuation alone that began while it waited for the chat", async () => {
  const job = lostTurn();
  const { waiting, letIn } = nextChatWaits();
  const late = cleanUp();
  await waiting;
  expect(await cleanUp()).toBe(1);
  const next = begin(job.thread_id, LIVE);
  expect(next.recovery_parent_op_id).toBe(job.op_id);
  letIn();
  await late;
  expectRunning(next);
  expect(continuations(job.op_id)).toHaveLength(1);
});

it.each([
  ["", true],
  [", without the lost turn's message", false],
])(
  "leaves the continuation alone when a chat is repaired later%s",
  async (_, hasMessage) => {
    const job = lostTurn();
    // What a clean-up passes on, also to its later tries for the chat.
    const options = {
      client,
      turn: getAcpTurnLease({
        project_id: job.project_id,
        path: job.path,
        message_date: job.assistant_message_date,
      })!,
      recoveryReason: "ACP worker stopped unexpectedly",
      orphan: {
        lease: listRunningAcpTurnLeases()[0],
        job,
      },
    };
    onSave = () => {
      throw Error("the chat can't be saved");
    };
    expect(await repairInterruptedAcpTurn(options)).toBe(true);
    expect(options.orphan).toMatchObject({ ended: true, endedJob: true });
    // (its change was lost with the save)
    rows = [];
    onSave = undefined;
    if (hasMessage) {
      chat().set({
        event: "chat",
        date: job.assistant_message_date,
        sender_id: "agent",
        message_id: job.op_id,
        thread_id: job.thread_id,
        generating: true,
        history: [{ content: "Working on it" }],
      });
    }
    enqueueAcpJob({
      project_id: PROJECT,
      account_id: job.account_id,
      session_id: "session-1",
      prompt: "go on",
      config: { workingDirectory: "/tmp" },
      recovery_parent_op_id: job.op_id,
      chat: {
        project_id: PROJECT,
        path: job.path,
        thread_id: job.thread_id,
        parent_message_id: "user-next",
        message_id: "turn-next",
        message_date: "2026-03-16T00:01:00.000Z",
        sender_id: "agent",
      },
    } as any);
    const next = begin(job.thread_id, LIVE);
    expect(await repairInterruptedAcpTurn(options)).toBe(true);
    if (hasMessage) {
      expect(message(job.op_id)).toMatchObject({
        generating: false,
        acp_interrupted: true,
      });
    }
    expectRunning(next);
  },
);

/** What Stop does with a turn whose worker doesn't answer. */
function stop(job: { op_id: string; project_id: string; path: string }) {
  setAcpJobState({ op_id: job.op_id, state: "interrupted", error: "stopped" });
  finalizeAcpTurnLease({
    key: {
      project_id: job.project_id,
      path: job.path,
      message_date: getAcpJobByOpId(job.op_id)!.assistant_message_date!,
    },
    state: "aborted",
    reason: "stopped",
    owner_instance_id: DEAD,
  });
}

it("doesn't continue a turn that a person stops while it waits for the chat", async () => {
  const job = lostTurn();
  const { waiting, letIn } = nextChatWaits();
  const late = cleanUp();
  await waiting;
  stop(job);
  letIn();
  expect(await late).toBe(0);
  expect(getAcpJobByOpId(job.op_id)?.error).toBe("stopped");
  expect(continuations(job.op_id)).toHaveLength(0);
  // (what the chat says is up to who ended it)
  expect(message(job.op_id).acp_interrupted_text).toBeUndefined();
});

it("doesn't continue a turn that a person stops while its chat is saved", async () => {
  const job = lostTurn();
  onSave = () => {
    onSave = undefined;
    stop(job);
  };
  await cleanUp();
  expect(getAcpJobByOpId(job.op_id)?.error).toBe("stopped");
  expect(continuations(job.op_id)).toHaveLength(0);
});

it("leaves a turn alone that another worker took while it did the one before", async () => {
  lostTurn("1");
  const job = lostTurn("2");
  const { waiting, letIn } = nextChatWaits();
  const slow = cleanUp();
  await waiting;
  getAcpDatabase()
    .prepare("UPDATE acp_jobs SET state='queued', worker_id=NULL WHERE op_id=?")
    .run(job.op_id);
  const again = begin(job.thread_id, LIVE);
  expect(again.op_id).toBe(job.op_id);
  letIn();
  expect(await slow).toBe(1);
  expectRunning(again);
  expect(continuations(job.op_id)).toHaveLength(0);
});

describe("while the project's host ends the same turn since its runtime was lost", () => {
  const hostEnds = async () =>
    await fenceAcpProjectAfterStop({ project_id: PROJECT, resume: true });

  async function projectRunsAgain() {
    await processAcpProjectFenceIntents(client);
    releaseAcpProjectFenceResumesAfterStart(PROJECT);
    await processAcpProjectFenceIntents(client);
  }

  function expectContinuedOnce(op_id: string) {
    const next = continuations(op_id);
    expect(next).toHaveLength(1);
    expect(next[0].state).toBe("queued");
    expect(listQueuedAcpJobs().map((job) => job.op_id)).toEqual([
      next[0].op_id,
    ]);
    expect(message(op_id)).toMatchObject({ generating: false });
  }

  it("leaves it to the host if that was first", async () => {
    const job = lostTurn();
    const { waiting, letIn } = nextChatWaits();
    const late = cleanUp();
    await waiting;
    await hostEnds();
    letIn();
    expect(await late).toBe(0);
    expect(continuations(job.op_id)).toHaveLength(0);
    expect(getAcpJobByOpId(job.op_id)?.recovery_code).toBe(
      ACP_FENCE_INTENT_RESUME_PENDING,
    );
    await projectRunsAgain();
    expectContinuedOnce(job.op_id);
  });

  it("holds the continuation for the host if that was second", async () => {
    const job = lostTurn();
    expect(await cleanUp()).toBe(1);
    await hostEnds();
    // nothing runs before the project does
    expect(listQueuedAcpJobs()).toHaveLength(0);
    await projectRunsAgain();
    expectContinuedOnce(job.op_id);
  });
});

describe("whether the worker of a turn is still there", () => {
  const MINUTE = 60_000;

  /** The turn's worker had the number of a process that runs now, and its last
   * sign of life was this long ago. */
  function lastSeen(ago: number, startTime?: string) {
    const job = lostTurn();
    const last = Date.now() - ago;
    const db = getAcpDatabase();
    db.prepare("UPDATE acp_turns SET started_at=?, heartbeat_at=?").run(
      last,
      last,
    );
    db.prepare("UPDATE acp_jobs SET started_at=?").run(last);
    db.prepare("DELETE FROM acp_workers WHERE worker_id=?").run(DEAD);
    worker(DEAD, process.pid, last, startTime);
    return job;
  }

  async function expectTurn(op_id: string, state: "running" | "interrupted") {
    // (without a list of live workers: each turn's own worker is what counts)
    await recoverOrphanedAcpTurns(client, { autoResume: true });
    expect(getAcpJobByOpId(op_id)?.state).toBe(state);
    expect(listRunningAcpTurnLeases()).toHaveLength(
      state === "running" ? 1 : 0,
    );
    expect(continuations(op_id)).toHaveLength(state === "running" ? 0 : 1);
  }
  const sinceBoot = (ago: number) =>
    Math.min(ago, Date.now() - bootTimeMs()! - 5000);
  const quietWarnings = () =>
    mockWarn.mock.calls.filter(([text]) => `${text}`.includes("is quiet"));

  it.each([5_000, 30_000])(
    "isn't if another process has its number (last seen %i ms ago)",
    async (ago) => {
      await expectTurn(lastSeen(ago, "1").op_id, "interrupted");
    },
  );

  it("is if its own process is there, however long it was quiet", async () => {
    // (but not since before the machine was booted, which is another test)
    const ago = sinceBoot(11 * MINUTE);
    const job = lastSeen(ago, processStartTimeTicks(process.pid));
    await expectTurn(job.op_id, "running");
    await expectTurn(job.op_id, "running");
    // one line for the turn, not one for each pass
    expect(quietWarnings()).toHaveLength(ago > 10 * MINUTE ? 1 : 0);
  });

  it("isn't reported as quiet before 10 minutes", async () => {
    const start = processStartTimeTicks(process.pid);
    await expectTurn(lastSeen(sinceBoot(3 * MINUTE), start).op_id, "running");
    expect(quietWarnings()).toHaveLength(0);
  });

  it("isn't if it was last seen before the machine was booted", async () => {
    const beforeBoot = Date.now() - bootTimeMs()! + 5000;
    const start = processStartTimeTicks(process.pid);
    const job = lastSeen(beforeBoot, start);
    // (not at once: the clock may have been set forward)
    await expectTurn(job.op_id, "running");
    const later = performance.now() + 60_000;
    const clock = jest.spyOn(performance, "now").mockReturnValue(later);
    try {
      await recoverOrphanedAcpTurns(client, { autoResume: true });
    } finally {
      clock.mockRestore();
    }
    // (whether it is continued depends on how long ago that was)
    expect(getAcpJobByOpId(job.op_id)?.state).toBe("interrupted");
    expect(listRunningAcpTurnLeases()).toHaveLength(0);
  });

  it("goes by the time if its start isn't known", async () => {
    await expectTurn(lastSeen(MINUTE).op_id, "running");
    getAcpDatabase().prepare("DELETE FROM acp_turns").run();
    getAcpDatabase().prepare("DELETE FROM acp_jobs").run();
    await expectTurn(lastSeen(3 * MINUTE).op_id, "interrupted");
  });

  it("never ends this worker's own turns", async () => {
    const job = lostTurn();
    // The id of this process is made up at its start; its rows show it.
    const own = acpTestInternals.instanceId;
    const db = getAcpDatabase();
    db.prepare("UPDATE acp_turns SET owner_instance_id=?").run(own);
    db.prepare("UPDATE acp_jobs SET worker_id=?").run(own);
    await recoverOrphanedAcpTurns(client, {
      // (its own row is late, so that it isn't in the list)
      liveOwnerIds: new Set([LIVE]),
      autoResume: true,
    });
    expect(getAcpJobByOpId(job.op_id)?.state).toBe("running");
    expect(listRunningAcpTurnLeases()).toHaveLength(1);
  });
});
