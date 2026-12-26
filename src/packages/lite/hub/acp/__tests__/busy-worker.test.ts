/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A worker's own loop cleans up after a lost worker, also while it has a turn
// of its own, and doesn't wait for a chat meanwhile.

import * as chatServer from "@cocalc/chat/server";
import * as daemonControl from "@cocalc/conat/ai/acp/daemon-control";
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
import {
  listRunningAcpTurnLeases,
  startAcpTurnLease,
} from "../../sqlite/acp-turns";
import { getAcpWorker, upsertAcpWorker } from "../../sqlite/acp-workers";
import { setAcpAdmissionLimitsProvider } from "../admission";
import { acpTestInternals, runDetachedAcpQueueWorker } from "../index";

const OWN = "worker-busy";
jest.mock("@cocalc/conat/ai/acp/daemon-control", () => {
  // (read when ../index is loaded, which loads this first)
  Object.assign(process.env, {
    COCALC_ACP_INSTANCE_ID: "worker-busy",
    COCALC_ACP_WORKER_POLL_MS: "20",
    COCALC_ACP_ORPHAN_RECOVERY_POLL_MS: "50",
    COCALC_ACP_WORKER_HEARTBEAT_MS: "20",
    COCALC_ACP_WORKER_DRAIN_QUIESCE_MS: "20",
  });
  return { initAcpDaemonControlService: jest.fn() };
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
jest.mock("../../blobs/download", () => ({
  ...jest.requireActual("../../blobs/download"),
  getBlobstore: () => ({}),
}));
jest.mock("../workspace-root", () => ({
  ...jest.requireActual("../workspace-root"),
  preferContainerExecutor: () => true,
}));
// (its files are in the data directory)
jest.mock("../worker-manager", () => ({
  ...jest.requireActual("../worker-manager"),
  clearAcpWorkerHeartbeat: async () => {},
  clearAcpWorkerHeartbeatSync: () => {},
  recordAcpWorkerHeartbeat: async () => {},
  sweepStaleAcpWorkerHeartbeats: async () => {},
}));

const acquire = jest.mocked(chatServer.acquireChatSyncDB);
const admission = jest.fn(async () => ({ runningPerAccount: 0 }));
const PROJECT = "00000000-1000-4000-8000-000000000000";
const DEAD = "worker-dead";
const NO_PROCESS = 2 ** 22 + 1;

const emptyChat = () =>
  ({
    isReady: () => true,
    get: () => [],
    get_one: () => undefined,
    set: () => {},
    commit: () => {},
    save: async () => {},
  }) as any;

const environment = { ...process.env };

beforeAll(() => {
  closeAcpDatabase();
  initAcpDatabase({ filename: ":memory:" });
  listQueuedAcpJobs();
  listRunningAcpTurnLeases();
  getAcpWorker("none");
  Object.assign(process.env, {
    COCALC_PROJECT_HOST_ACP_WORKER: "1",
    PROJECT_HOST_ID: "host",
    COCALC_PROJECT_HOST_ACP_WORKER_BUNDLE_VERSION: "1",
    COCALC_PROJECT_HOST_ACP_WORKER_BUNDLE_PATH: "/bundle",
  });
});

beforeEach(() => {
  for (const table of ["acp_jobs", "acp_turns", "acp_workers"]) {
    getAcpDatabase().prepare(`DELETE FROM ${table}`).run();
  }
  acquire.mockReset().mockImplementation(async () => emptyChat());
  // Nothing that is queued is started: that is another matter.
  admission.mockClear();
  setAcpAdmissionLimitsProvider(admission);
  jest
    .mocked(daemonControl.initAcpDaemonControlService)
    .mockReset()
    .mockResolvedValue({ close: () => {} } as any);
  const ago = Date.now() - 60_000;
  upsertAcpWorker({
    worker_id: DEAD,
    host_id: "host",
    bundle_version: "1",
    bundle_path: "/bundle",
    pid: NO_PROCESS,
    state: "active",
    started_at: ago,
    last_heartbeat_at: ago,
    last_seen_running_jobs: 0,
    last_queue_progress_at: ago,
  } as any);
});

afterEach(() => {
  acpTestInternals.cancelQueuedAcpJobThreadRetries();
  acpTestInternals.cancelDelayedAcpQueueWake();
});

afterAll(() => {
  setAcpAdmissionLimitsProvider(undefined);
  process.env = environment;
  closeAcpDatabase();
});

function queue(name: string) {
  return enqueueAcpJob({
    project_id: PROJECT,
    account_id: "00000000-1000-4000-8000-000000000001",
    session_id: `session-${name}`,
    prompt: "test",
    config: { workingDirectory: "/tmp" },
    chat: {
      project_id: PROJECT,
      path: `${name}.chat`,
      thread_id: `thread-${name}`,
      parent_message_id: `user-${name}`,
      message_id: `turn-${name}`,
      message_date: new Date().toISOString(),
      sender_id: "agent",
    },
  } as any);
}

function runningTurn(name: string, worker_id: string, pid: number) {
  const { project_id, path, thread_id } = queue(name);
  const job = claimNextQueuedAcpJobForThread({
    project_id,
    path,
    thread_id,
    worker_id,
  })!;
  startAcpTurnLease({
    context: {
      project_id,
      path,
      thread_id,
      message_id: job.assistant_message_id,
      message_date: job.assistant_message_date,
      sender_id: "agent",
    } as any,
    owner_instance_id: worker_id,
    pid,
    approver_account_id: job.account_id!,
  });
  return job;
}

async function until(what: () => boolean) {
  const end = Date.now() + 5000;
  while (!what()) {
    if (Date.now() > end) throw Error(`never happened: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const state = (op_id: string) => getAcpJobByOpId(op_id)?.state;

/** Runs the worker's real loop, with a turn of its own from the beginning. */
async function whileBusy(
  test: (own: { op_id: string }) => Promise<void>,
): Promise<void> {
  const own = runningTurn("own", OWN, process.pid);
  const worker = runDetachedAcpQueueWorker({} as any, { idleExitMs: null });
  try {
    await until(
      () =>
        jest.mocked(daemonControl.initAcpDaemonControlService).mock.calls
          .length > 0,
    );
    await test(own);
    expect(state(own.op_id)).toBe("running");
  } finally {
    setAcpJobState({ op_id: own.op_id, state: "completed" });
    getAcpDatabase().prepare("DELETE FROM acp_turns").run();
    const [options] = jest.mocked(daemonControl.initAcpDaemonControlService)
      .mock.calls[0];
    await options.requestDrain({ reason: "the test is over" });
    await worker;
  }
}

it("ends and continues a lost worker's turn while it has its own", async () => {
  const lost = runningTurn("lost", DEAD, NO_PROCESS);
  await whileBusy(async () => {
    await until(() => state(lost.op_id) === "interrupted");
    await until(
      () =>
        listAcpJobsByRecoveryParent({ recovery_parent_op_id: lost.op_id })
          .length === 1,
    );
    expect(listRunningAcpTurnLeases().map((turn) => turn.path)).toEqual([
      "own.chat",
    ]);
  });
});

it("goes on with its queue while a lost turn's chat doesn't open", async () => {
  const lost = runningTurn("lost", DEAD, NO_PROCESS);
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  acquire.mockImplementation(async ({ path }: any) => {
    if (path === "lost.chat") await opened;
    return emptyChat();
  });
  await whileBusy(async () => {
    try {
      await until(() =>
        acquire.mock.calls.some(([options]) => options.path === "lost.chat"),
      );
      const before = admission.mock.calls.length;
      queue("new");
      await until(() => admission.mock.calls.length > before);
      expect(state(lost.op_id)).toBe("running");
    } finally {
      open();
    }
    await until(() => state(lost.op_id) === "interrupted");
  });
});
