import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { setConatPassword } from "@cocalc/backend/data";
import {
  __test__,
  configureProjectHostAcpWorkerLauncher,
  ensureProjectHostAcpWorkerRunning,
  partitionManageableProjectHostAcpWorkers,
  partitionExpectedProjectHostAcpWorkers,
  registeredManageableProjectHostAcpWorkers,
  planProjectHostAcpWorkerRollout,
  shouldTerminateOverdueDrainingWorker,
} from "./hub/acp/worker-manager";
import { acpDaemonControlClient } from "@cocalc/conat/ai/acp/daemon-control";
import {
  getAcpWorker,
  listAcpWorkers,
  stopAcpWorker,
} from "@cocalc/lite/hub/sqlite/acp-workers";
import {
  countRunningAcpJobsForWorker,
  decodeAcpJobRequest,
  latestAcpJobUpdateForWorker,
  listRunningAcpJobsByWorker,
  oldestClaimableQueuedAcpJobTimestamp,
} from "@cocalc/lite/hub/sqlite/acp-jobs";
import { countRunningAcpTurnLeasesForWorker } from "@cocalc/lite/hub/sqlite/acp-turns";
import { getProjectHostConatClient } from "./runtime-client";
import {
  __test__ as workerHealthTest,
  isUnexpectedAcpWorkerTermination,
  summarizeProjectHostAcpWorkerHealth,
} from "./hub/acp/worker-health";

jest.mock("@cocalc/lite/hub/sqlite/acp-workers", () => ({
  getAcpWorker: jest.fn(),
  listAcpWorkers: jest.fn(() => []),
  stopAcpWorker: jest.fn(),
}));
jest.mock("@cocalc/lite/hub/sqlite/acp-jobs", () => ({
  countRunningAcpJobsForWorker: jest.fn(() => 0),
  decodeAcpJobRequest: jest.fn((row) => JSON.parse(row.request_json ?? "{}")),
  latestAcpJobUpdateForWorker: jest.fn(() => undefined),
  listRunningAcpJobsByWorker: jest.fn(() => []),
  oldestClaimableQueuedAcpJobTimestamp: jest.fn(() => undefined),
}));
jest.mock("@cocalc/lite/hub/sqlite/acp-turns", () => ({
  countRunningAcpTurnLeasesForWorker: jest.fn(() => 0),
}));
jest.mock("@cocalc/conat/ai/acp/daemon-control", () => ({
  acpDaemonControlClient: jest.fn(),
}));
jest.mock("./runtime-client", () => ({
  getProjectHostConatClient: jest.fn(),
}));
jest.mock("./hub/acp/worker-target", () => ({
  readProjectHostAcpWorkerTarget: jest.fn(),
}));

const mockGetAcpWorker = getAcpWorker as jest.MockedFunction<
  typeof getAcpWorker
>;
const mockListAcpWorkers = listAcpWorkers as jest.MockedFunction<
  typeof listAcpWorkers
>;
const mockStopAcpWorker = stopAcpWorker as jest.MockedFunction<
  typeof stopAcpWorker
>;
const mockCountRunningAcpJobsForWorker =
  countRunningAcpJobsForWorker as jest.MockedFunction<
    typeof countRunningAcpJobsForWorker
  >;
const mockLatestAcpJobUpdateForWorker =
  latestAcpJobUpdateForWorker as jest.MockedFunction<
    typeof latestAcpJobUpdateForWorker
  >;
const mockListRunningAcpJobsByWorker =
  listRunningAcpJobsByWorker as jest.MockedFunction<
    typeof listRunningAcpJobsByWorker
  >;
const mockDecodeAcpJobRequest = decodeAcpJobRequest as jest.MockedFunction<
  typeof decodeAcpJobRequest
>;
const mockOldestClaimableQueuedAcpJobTimestamp =
  oldestClaimableQueuedAcpJobTimestamp as jest.MockedFunction<
    typeof oldestClaimableQueuedAcpJobTimestamp
  >;
const mockCountRunningAcpTurnLeasesForWorker =
  countRunningAcpTurnLeasesForWorker as jest.MockedFunction<
    typeof countRunningAcpTurnLeasesForWorker
  >;

beforeEach(() => {
  mockGetAcpWorker.mockReset();
  mockListAcpWorkers.mockReset();
  mockListAcpWorkers.mockReturnValue([]);
  mockStopAcpWorker.mockReset();
  mockCountRunningAcpJobsForWorker.mockReset();
  mockCountRunningAcpJobsForWorker.mockReturnValue(0);
  mockLatestAcpJobUpdateForWorker.mockReset();
  mockLatestAcpJobUpdateForWorker.mockReturnValue(undefined);
  mockListRunningAcpJobsByWorker.mockReset();
  mockListRunningAcpJobsByWorker.mockReturnValue([]);
  mockDecodeAcpJobRequest.mockClear();
  mockDecodeAcpJobRequest.mockImplementation((row) =>
    JSON.parse(row.request_json ?? "{}"),
  );
  mockOldestClaimableQueuedAcpJobTimestamp.mockReset();
  mockOldestClaimableQueuedAcpJobTimestamp.mockReturnValue(undefined);
  mockCountRunningAcpTurnLeasesForWorker.mockReset();
  // The supervisor's own client is ready unless a test says otherwise.
  jest.mocked(getProjectHostConatClient).mockReset();
  jest
    .mocked(getProjectHostConatClient)
    .mockReturnValue(connectedClient() as any);
  mockCountRunningAcpTurnLeasesForWorker.mockReturnValue(0);
});

describe("ACP worker health", () => {
  it("reports unexpected supervisor replacements during the rolling window", () => {
    const now = Date.UTC(2026, 8, 14, 20, 0, 0);
    expect(isUnexpectedAcpWorkerTermination("managed_component_rollout")).toBe(
      false,
    );
    expect(isUnexpectedAcpWorkerTermination("queue_stalled_worker")).toBe(true);
    expect(
      summarizeProjectHostAcpWorkerHealth({
        now,
        oldestQueuedAt: now - 10 * 60_000,
        events: [
          {
            at_ms: now - workerHealthTest.degradedWindowMs - 1,
            reason: "queue_stalled_worker",
          },
          {
            at_ms: now - 30_000,
            reason: "unresponsive_worker",
          },
        ],
      }),
    ).toMatchObject({
      status: "degraded",
      unexpected_terminations: 1,
      latest_termination_reason: "unresponsive_worker",
      oldest_queued_age_ms: 10 * 60_000,
    });
  });
});

describe("planProjectHostAcpWorkerRollout", () => {
  const launch = {
    command: "/usr/bin/node",
    args: ["/opt/cocalc/project-host/bundles/current/main/index.js"],
    nodeLike: true,
    resolvedCommand: "/usr/bin/node",
    resolvedEntryPoint:
      "/opt/cocalc/project-host/bundles/current/main/index.js",
  };

  it("keeps the newest worker on the current bundle active and drains the rest", () => {
    const workers = [
      {
        pid: 101,
        env: {
          COCALC_PROJECT_HOST_ACP_WORKER: "1",
          COCALC_PROJECT_HOST_ACP_WORKER_CAPABILITY: "rolling-v1",
          COCALC_ACP_INSTANCE_ID: "worker-old",
        },
        cmdline: [
          "/usr/bin/node",
          "/opt/cocalc/project-host/bundles/old/main/index.js",
        ],
      },
      {
        pid: 102,
        env: {
          COCALC_PROJECT_HOST_ACP_WORKER: "1",
          COCALC_PROJECT_HOST_ACP_WORKER_CAPABILITY: "rolling-v1",
          COCALC_ACP_INSTANCE_ID: "worker-current-1",
        },
        cmdline: [
          "/usr/bin/node",
          "/opt/cocalc/project-host/bundles/current/main/index.js",
        ],
      },
      {
        pid: 103,
        env: {
          COCALC_PROJECT_HOST_ACP_WORKER: "1",
          COCALC_PROJECT_HOST_ACP_WORKER_CAPABILITY: "rolling-v1",
          COCALC_ACP_INSTANCE_ID: "worker-current-2",
        },
        cmdline: [
          "/usr/bin/node",
          "/opt/cocalc/project-host/bundles/current/main/index.js",
        ],
      },
    ];

    expect(
      planProjectHostAcpWorkerRollout({
        workers: workers as any,
        launch: launch as any,
      }),
    ).toEqual({
      activePid: 103,
      drainingPids: [101, 102],
      terminatePids: [],
      spawnNewActive: false,
    });
  });

  it("spawns a new active worker when only older rolling workers exist", () => {
    const workers = [
      {
        pid: 201,
        env: {
          COCALC_PROJECT_HOST_ACP_WORKER: "1",
          COCALC_PROJECT_HOST_ACP_WORKER_CAPABILITY: "rolling-v1",
          COCALC_ACP_INSTANCE_ID: "worker-old",
        },
        cmdline: [
          "/usr/bin/node",
          "/opt/cocalc/project-host/bundles/old/main/index.js",
        ],
      },
    ];

    expect(
      planProjectHostAcpWorkerRollout({
        workers: workers as any,
        launch: launch as any,
      }),
    ).toEqual({
      activePid: undefined,
      drainingPids: [201],
      terminatePids: [],
      spawnNewActive: true,
    });
  });

  it("preserves an older-bundle worker during steady-state project-host startup", () => {
    const workers = [
      {
        pid: 201,
        env: {
          COCALC_PROJECT_HOST_ACP_WORKER: "1",
          COCALC_PROJECT_HOST_ACP_WORKER_CAPABILITY: "rolling-v1",
          COCALC_ACP_INSTANCE_ID: "worker-old",
        },
        cmdline: [
          "/usr/bin/node",
          "/opt/cocalc/project-host/bundles/old/main/index.js",
        ],
      },
    ];

    expect(
      planProjectHostAcpWorkerRollout({
        workers: workers as any,
        launch: launch as any,
        preserveMismatchedActive: true,
      }),
    ).toEqual({
      activePid: 201,
      drainingPids: [],
      terminatePids: [],
      spawnNewActive: false,
    });
  });

  it("spawns a new active worker when the only current-bundle worker is already draining", () => {
    const workers = [
      {
        pid: 401,
        env: {
          COCALC_PROJECT_HOST_ACP_WORKER: "1",
          COCALC_PROJECT_HOST_ACP_WORKER_CAPABILITY: "rolling-v1",
          COCALC_ACP_INSTANCE_ID: "worker-current-draining",
        },
        cmdline: [
          "/usr/bin/node",
          "/opt/cocalc/project-host/bundles/current/main/index.js",
        ],
      },
    ];

    expect(
      planProjectHostAcpWorkerRollout({
        workers: workers as any,
        launch: launch as any,
        drainingWorkerIds: ["worker-current-draining"],
      }),
    ).toEqual({
      activePid: undefined,
      drainingPids: [401],
      terminatePids: [],
      spawnNewActive: true,
    });
  });

  it("treats legacy workers as non-cooperative during the rollout transition", () => {
    const workers = [
      {
        pid: 301,
        env: {
          COCALC_PROJECT_HOST_ACP_WORKER: "1",
        },
        cmdline: [
          "/usr/bin/node",
          "/opt/cocalc/project-host/bundles/old/main/index.js",
        ],
      },
    ];

    expect(
      planProjectHostAcpWorkerRollout({
        workers: workers as any,
        launch: launch as any,
      }),
    ).toEqual({
      activePid: undefined,
      drainingPids: [],
      terminatePids: [301],
      spawnNewActive: true,
    });
  });

  it("ignores ACP-tagged descendant processes that do not match the worker entrypoint", () => {
    const workers = [
      {
        pid: 501,
        env: {
          COCALC_PROJECT_HOST_ACP_WORKER: "1",
          COCALC_PROJECT_HOST_ACP_WORKER_CAPABILITY: "rolling-v1",
          COCALC_ACP_INSTANCE_ID: "worker-current",
        },
        cmdline: [
          "/usr/bin/node",
          "/opt/cocalc/project-host/bundles/current/main/index.js",
        ],
      },
      {
        pid: 777,
        env: {
          COCALC_PROJECT_HOST_ACP_WORKER: "1",
          COCALC_PROJECT_HOST_ACP_WORKER_CAPABILITY: "rolling-v1",
          COCALC_ACP_INSTANCE_ID: "worker-current",
        },
        cmdline: ["/usr/bin/git", "status"],
      },
    ];

    expect(
      partitionExpectedProjectHostAcpWorkers({
        workers: workers as any,
        launch: launch as any,
      }),
    ).toEqual({
      expectedWorkers: [workers[0]],
      ignoredWorkers: [workers[1]],
    });
  });

  it("requires a matching host-owned registration before fencing a worker", () => {
    const worker = {
      pid: 501,
      start_time_ticks: "12345",
      env: {
        COCALC_PROJECT_HOST_ACP_WORKER: "1",
        COCALC_ACP_INSTANCE_ID: "worker-current",
        PROJECT_HOST_ID: "host-1",
      },
      cmdline: [
        "/usr/bin/node",
        "/opt/cocalc/project-host/bundles/current/main/index.js",
      ],
    };
    const row = {
      worker_id: "worker-current",
      host_id: "host-1",
      bundle_version: "current",
      bundle_path: "/opt/cocalc/project-host/bundles/current",
      pid: 501,
      pid_start_time_ticks: "12345",
      state: "active",
      started_at: 1,
      last_heartbeat_at: 1,
      last_seen_running_jobs: 0,
      last_queue_progress_at: 1,
    } as const;

    expect(
      registeredManageableProjectHostAcpWorkers({
        workers: [worker],
        launch: launch as any,
        rows: [],
      }),
    ).toEqual([]);
    expect(
      registeredManageableProjectHostAcpWorkers({
        workers: [worker],
        launch: launch as any,
        rows: [{ ...row, pid: 999 }],
      }),
    ).toEqual([]);
    expect(
      registeredManageableProjectHostAcpWorkers({
        workers: [worker],
        launch: launch as any,
        rows: [{ ...row, pid_start_time_ticks: "54321" }],
      }),
    ).toEqual([]);
    expect(
      registeredManageableProjectHostAcpWorkers({
        workers: [worker],
        launch: launch as any,
        rows: [row],
      }),
    ).toEqual([worker]);
  });

  it("accepts ACP workers that use the project-host process title as argv0", () => {
    const workers = [
      {
        pid: 601,
        env: {
          COCALC_PROJECT_HOST_ACP_WORKER: "1",
          COCALC_PROJECT_HOST_ACP_WORKER_CAPABILITY: "rolling-v1",
          COCALC_ACP_INSTANCE_ID: "worker-current",
        },
        cmdline: [
          "project-host:acp-worker",
          "/opt/cocalc/project-host/bundles/current/main/index.js",
        ],
      },
      {
        pid: 602,
        env: {
          COCALC_PROJECT_HOST_ACP_WORKER: "1",
          COCALC_PROJECT_HOST_ACP_WORKER_CAPABILITY: "rolling-v1",
          COCALC_ACP_INSTANCE_ID: "worker-current-wrong-entry",
        },
        cmdline: [
          "project-host:acp-worker",
          "/opt/cocalc/project-host/bundles/old/main/index.js",
        ],
      },
    ];

    expect(
      partitionExpectedProjectHostAcpWorkers({
        workers: workers as any,
        launch: launch as any,
      }),
    ).toEqual({
      expectedWorkers: [workers[0]],
      ignoredWorkers: [workers[1]],
    });
  });

  it("accepts titled ACP workers whose bundle identity only exists in env", () => {
    const workers = [
      {
        pid: 701,
        env: {
          COCALC_PROJECT_HOST_ACP_WORKER: "1",
          COCALC_PROJECT_HOST_ACP_WORKER_CAPABILITY: "rolling-v1",
          COCALC_ACP_INSTANCE_ID: "worker-current",
          COCALC_PROJECT_HOST_ACP_WORKER_BUNDLE_PATH:
            "/opt/cocalc/project-host/bundles/current",
          COCALC_PROJECT_HOST_ACP_WORKER_BUNDLE_VERSION: "current",
        },
        cmdline: ["project-host:acp-worker"],
      },
      {
        pid: 702,
        env: {
          COCALC_PROJECT_HOST_ACP_WORKER: "1",
          COCALC_PROJECT_HOST_ACP_WORKER_CAPABILITY: "rolling-v1",
          COCALC_ACP_INSTANCE_ID: "worker-old",
          COCALC_PROJECT_HOST_ACP_WORKER_BUNDLE_PATH:
            "/opt/cocalc/project-host/bundles/old",
          COCALC_PROJECT_HOST_ACP_WORKER_BUNDLE_VERSION: "old",
        },
        cmdline: ["project-host:acp-worker"],
      },
    ];

    expect(
      partitionExpectedProjectHostAcpWorkers({
        workers: workers as any,
        launch: launch as any,
      }),
    ).toEqual({
      expectedWorkers: [workers[0]],
      ignoredWorkers: [workers[1]],
    });
  });

  it("treats older-bundle ACP workers as manageable for supervisor cleanup", () => {
    const workers = [
      {
        pid: 801,
        env: {
          COCALC_PROJECT_HOST_ACP_WORKER: "1",
          COCALC_PROJECT_HOST_ACP_WORKER_CAPABILITY: "rolling-v1",
          COCALC_ACP_INSTANCE_ID: "worker-current",
        },
        cmdline: [
          "/usr/bin/node",
          "/opt/cocalc/project-host/bundles/current/main/index.js",
        ],
      },
      {
        pid: 802,
        env: {
          COCALC_PROJECT_HOST_ACP_WORKER: "1",
          COCALC_PROJECT_HOST_ACP_WORKER_CAPABILITY: "rolling-v1",
          COCALC_ACP_INSTANCE_ID: "worker-old",
        },
        cmdline: [
          "/usr/bin/node",
          "/opt/cocalc/project-host/bundles/old/main/index.js",
        ],
      },
      {
        pid: 803,
        env: {
          COCALC_PROJECT_HOST_ACP_WORKER: "1",
          COCALC_PROJECT_HOST_ACP_WORKER_CAPABILITY: "rolling-v1",
          COCALC_ACP_INSTANCE_ID: "worker-descendant",
        },
        cmdline: ["/usr/bin/git", "status"],
      },
    ];

    expect(
      partitionManageableProjectHostAcpWorkers({
        workers: workers as any,
        launch: launch as any,
      }),
    ).toEqual({
      managedWorkers: [workers[0], workers[1]],
      ignoredWorkers: [workers[2]],
    });
  });

  it("treats titled older-bundle ACP workers with env-only bundle metadata as manageable", () => {
    const workers = [
      {
        pid: 901,
        env: {
          COCALC_PROJECT_HOST_ACP_WORKER: "1",
          COCALC_PROJECT_HOST_ACP_WORKER_CAPABILITY: "rolling-v1",
          COCALC_ACP_INSTANCE_ID: "worker-current",
          COCALC_PROJECT_HOST_ACP_WORKER_BUNDLE_PATH:
            "/opt/cocalc/project-host/bundles/current",
          COCALC_PROJECT_HOST_ACP_WORKER_BUNDLE_VERSION: "current",
        },
        cmdline: ["project-host:acp-worker"],
      },
      {
        pid: 902,
        env: {
          COCALC_PROJECT_HOST_ACP_WORKER: "1",
          COCALC_PROJECT_HOST_ACP_WORKER_CAPABILITY: "rolling-v1",
          COCALC_ACP_INSTANCE_ID: "worker-old",
          COCALC_PROJECT_HOST_ACP_WORKER_BUNDLE_PATH:
            "/opt/cocalc/project-host/bundles/old",
          COCALC_PROJECT_HOST_ACP_WORKER_BUNDLE_VERSION: "old",
        },
        cmdline: ["project-host:acp-worker"],
      },
      {
        pid: 903,
        env: {
          COCALC_PROJECT_HOST_ACP_WORKER: "1",
          COCALC_PROJECT_HOST_ACP_WORKER_CAPABILITY: "rolling-v1",
          COCALC_ACP_INSTANCE_ID: "worker-descendant",
        },
        cmdline: ["project-host:acp-worker"],
      },
    ];

    expect(
      partitionManageableProjectHostAcpWorkers({
        workers: workers as any,
        launch: launch as any,
      }),
    ).toEqual({
      managedWorkers: [workers[0], workers[1]],
      ignoredWorkers: [workers[2]],
    });
  });
});

describe("ACP worker spawn backoff", () => {
  beforeEach(() => {
    __test__.resetProjectHostAcpWorkerSpawnBackoff();
    jest.spyOn(Date, "now").mockReturnValue(1_000);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("uses bounded exponential delays between repeated spawn attempts", () => {
    expect(__test__.projectHostAcpWorkerSpawnBackoffRemainingMs()).toBe(0);

    expect(__test__.noteProjectHostAcpWorkerSpawn()).toEqual({
      attempt: 1,
      backoffMs: 5_000,
    });
    expect(__test__.projectHostAcpWorkerSpawnBackoffRemainingMs()).toBe(5_000);

    jest.spyOn(Date, "now").mockReturnValue(6_000);
    expect(__test__.noteProjectHostAcpWorkerSpawn()).toEqual({
      attempt: 2,
      backoffMs: 10_000,
    });
    expect(__test__.projectHostAcpWorkerSpawnBackoffRemainingMs()).toBe(10_000);
  });

  it("resets the backoff once a healthy worker is recognized", () => {
    __test__.noteProjectHostAcpWorkerSpawn();
    expect(__test__.projectHostAcpWorkerSpawnBackoffRemainingMs()).toBe(5_000);

    __test__.resetProjectHostAcpWorkerSpawnBackoff();
    expect(__test__.projectHostAcpWorkerSpawnBackoffRemainingMs()).toBe(0);
  });
});

describe("ACP worker control startup grace", () => {
  afterEach(() => {
    jest.restoreAllMocks();
    mockGetAcpWorker.mockReset();
  });

  it("gives newly spawned workers time to register control RPCs", () => {
    jest.spyOn(Date, "now").mockReturnValue(10_000);
    expect(
      __test__.workerControlStartupGraceExpired({
        pid: 1001,
        env: {
          COCALC_PROJECT_HOST_ACP_WORKER_STARTED_AT: "9000",
        },
        cmdline: ["project-host:acp-worker"],
      } as any),
    ).toBe(false);
  });

  it("treats workers without spawn timestamps as past grace", () => {
    expect(
      __test__.workerControlStartupGraceExpired({
        pid: 1002,
        env: {},
        cmdline: ["project-host:acp-worker"],
      } as any),
    ).toBe(true);
  });

  it("treats an unresponsive worker with a fresh database heartbeat as live", () => {
    jest.spyOn(Date, "now").mockReturnValue(100_000);
    mockGetAcpWorker.mockReturnValue({
      worker_id: "worker-current",
      host_id: "host-1",
      bundle_version: "current",
      bundle_path: "/opt/cocalc/project-host/bundles/current",
      pid: 1003,
      state: "active",
      started_at: 1_000,
      last_heartbeat_at: 92_000,
      last_seen_running_jobs: 1,
      last_queue_progress_at: 92_000,
    });

    expect(
      __test__.workerDatabaseStateProtectsUnresponsiveWorker({
        pid: 1003,
        env: {
          COCALC_ACP_INSTANCE_ID: "worker-current",
        },
        cmdline: ["project-host:acp-worker"],
      } as any),
    ).toBe(true);
  });

  it("does not treat a stale database heartbeat without running jobs as live", () => {
    jest.spyOn(Date, "now").mockReturnValue(100_000);
    mockGetAcpWorker.mockReturnValue({
      worker_id: "worker-current",
      host_id: "host-1",
      bundle_version: "current",
      bundle_path: "/opt/cocalc/project-host/bundles/current",
      pid: 1004,
      state: "active",
      started_at: 1_000,
      last_heartbeat_at: 30_000,
      last_seen_running_jobs: 0,
      last_queue_progress_at: 30_000,
    });

    expect(
      __test__.workerDatabaseStateProtectsUnresponsiveWorker({
        pid: 1004,
        env: {
          COCALC_ACP_INSTANCE_ID: "worker-current",
        },
        cmdline: ["project-host:acp-worker"],
      } as any),
    ).toBe(false);
  });

  it("protects an unresponsive worker with a running turn lease even when its heartbeat is stale", () => {
    jest.spyOn(Date, "now").mockReturnValue(100_000);
    mockGetAcpWorker.mockReturnValue({
      worker_id: "worker-current",
      host_id: "host-1",
      bundle_version: "current",
      bundle_path: "/opt/cocalc/project-host/bundles/current",
      pid: 1005,
      state: "active",
      started_at: 1_000,
      last_heartbeat_at: 70_000,
      last_seen_running_jobs: 1,
      last_queue_progress_at: 70_000,
    });
    mockListRunningAcpJobsByWorker.mockReturnValue([
      { worker_id: "worker-current" } as any,
    ]);
    mockCountRunningAcpTurnLeasesForWorker.mockReturnValue(1);

    expect(
      __test__.workerDatabaseStateProtectsUnresponsiveWorker({
        pid: 1005,
        env: {
          COCALC_ACP_INSTANCE_ID: "worker-current",
        },
        cmdline: ["project-host:acp-worker"],
      } as any),
    ).toBe(true);
  });

  it("protects an unresponsive worker while ACP backlog is inside the stall grace period", () => {
    jest.spyOn(Date, "now").mockReturnValue(100_000);
    mockGetAcpWorker.mockReturnValue({
      worker_id: "worker-current",
      host_id: "host-1",
      bundle_version: "current",
      bundle_path: "/opt/cocalc/project-host/bundles/current",
      pid: 1006,
      state: "active",
      started_at: 1_000,
      last_heartbeat_at: 70_000,
      last_seen_running_jobs: 0,
      last_queue_progress_at: 70_000,
    });
    mockOldestClaimableQueuedAcpJobTimestamp.mockReturnValue(95_000);

    expect(
      __test__.workerDatabaseStateProtectsUnresponsiveWorker({
        pid: 1006,
        env: {
          COCALC_ACP_INSTANCE_ID: "worker-current",
        },
        cmdline: ["project-host:acp-worker"],
      } as any),
    ).toBe(true);
  });

  it("protects an unresponsive worker with fresh queue progress despite backlog", () => {
    jest.spyOn(Date, "now").mockReturnValue(100_000);
    mockGetAcpWorker.mockReturnValue({
      worker_id: "worker-current",
      host_id: "host-1",
      bundle_version: "current",
      bundle_path: "/opt/cocalc/project-host/bundles/current",
      pid: 1007,
      state: "active",
      started_at: 1_000,
      last_heartbeat_at: 98_000,
      last_seen_running_jobs: 1,
      last_queue_progress_at: 70_000,
    });
    mockListRunningAcpJobsByWorker.mockReturnValue([
      {
        worker_id: "worker-current",
        updated_at: 80_000,
        created_at: 80_000,
      } as any,
    ]);
    mockOldestClaimableQueuedAcpJobTimestamp.mockReturnValue(80_000);

    expect(
      __test__.workerDatabaseStateProtectsUnresponsiveWorker({
        pid: 1007,
        env: {
          COCALC_ACP_INSTANCE_ID: "worker-current",
        },
        cmdline: ["project-host:acp-worker"],
      } as any),
    ).toBe(true);
  });

  it("does not protect an unresponsive worker when stale backlog has no queue progress", () => {
    jest.spyOn(Date, "now").mockReturnValue(200_000);
    mockGetAcpWorker.mockReturnValue({
      worker_id: "worker-current",
      host_id: "host-1",
      bundle_version: "current",
      bundle_path: "/opt/cocalc/project-host/bundles/current",
      pid: 1008,
      state: "active",
      started_at: 1_000,
      last_heartbeat_at: 195_000,
      last_seen_running_jobs: 1,
      last_queue_progress_at: 50_000,
    });
    mockOldestClaimableQueuedAcpJobTimestamp.mockReturnValue(50_000);

    expect(
      __test__.workerDatabaseStateProtectsUnresponsiveWorker(
        {
          pid: 1008,
          env: {
            COCALC_ACP_INSTANCE_ID: "worker-current",
          },
          cmdline: ["project-host:acp-worker"],
        } as any,
        200_000,
      ),
    ).toBe(false);
  });
});

// The supervisor's own Conat client, ready to send probes.
function connectedClient() {
  return { isConnected: () => true, info: { user: {} } };
}

describe("unresponsive ACP workers", () => {
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  const worker = {
    pid: 1201,
    env: {
      COCALC_ACP_INSTANCE_ID: "worker-quiet",
      COCALC_PROJECT_HOST_ACP_WORKER_STARTED_AT: "1000",
    },
    cmdline: ["project-host:acp-worker"],
  } as any;
  const now = 1_000_000;
  function row(last_heartbeat_at: number) {
    return {
      worker_id: "worker-quiet",
      host_id: "host-1",
      bundle_version: "current",
      bundle_path: "/opt/cocalc/project-host/bundles/current",
      pid: 1201,
      state: "active",
      started_at: 1_000,
      last_heartbeat_at,
      last_seen_running_jobs: 0,
      last_queue_progress_at: last_heartbeat_at,
    } as any;
  }
  const sleeping = () => "S";

  it("terminates an idle worker that has failed its probe for 30 s with a heartbeat over 60 s old", () => {
    mockGetAcpWorker.mockReturnValue(row(now - 61_000));
    expect(
      __test__.shouldTerminateUnresponsiveWorker({
        worker,
        failingForMs: 30_000,
        now,
        processState: sleeping,
      }),
    ).toBe(true);
  });

  it("keeps a worker after one missed probe", () => {
    mockGetAcpWorker.mockReturnValue(row(now - 61_000));
    expect(
      __test__.shouldTerminateUnresponsiveWorker({
        worker,
        failingForMs: 0,
        now,
        processState: sleeping,
      }),
    ).toBe(false);
    expect(
      __test__.shouldTerminateUnresponsiveWorker({
        worker,
        failingForMs: 29_000,
        now,
        processState: sleeping,
      }),
    ).toBe(false);
  });

  it("keeps a worker whose heartbeat stalled for less than 60 s", () => {
    // A slow disk can hold the worker's event loop for tens of seconds.
    mockGetAcpWorker.mockReturnValue(row(now - 20_000));
    expect(
      __test__.shouldTerminateUnresponsiveWorker({
        worker,
        failingForMs: 30_000,
        now,
        processState: sleeping,
      }),
    ).toBe(false);
  });

  it("protects a heartbeating worker only up to the bound, then replaces it", () => {
    // Fresh heartbeat: the worker's timers still write SQLite while its
    // control service does not answer.
    mockGetAcpWorker.mockReturnValue(row(now - 5_000));
    expect(
      __test__.shouldTerminateUnresponsiveWorker({
        worker,
        failingForMs: 4 * 60_000,
        now,
        processState: sleeping,
      }),
    ).toBe(false);
    expect(
      __test__.shouldTerminateUnresponsiveWorker({
        worker,
        failingForMs: 5 * 60_000,
        now,
        processState: sleeping,
      }),
    ).toBe(true);
  });

  it("replaces a worker holding a running turn lease once the bound has passed", () => {
    // A stale heartbeat, so only the lease protects the worker.
    mockGetAcpWorker.mockReturnValue(row(now - 61_000));
    mockCountRunningAcpTurnLeasesForWorker.mockReturnValue(1);
    try {
      expect(
        __test__.shouldTerminateUnresponsiveWorker({
          worker,
          failingForMs: 60_000,
          now,
          processState: sleeping,
        }),
      ).toBe(false);
      expect(
        __test__.shouldTerminateUnresponsiveWorker({
          worker,
          failingForMs: 6 * 60_000,
          now,
          processState: sleeping,
        }),
      ).toBe(true);
    } finally {
      mockCountRunningAcpTurnLeasesForWorker.mockReturnValue(0);
    }
  });

  it("still does not kill a protected worker blocked on I/O past the bound", () => {
    mockGetAcpWorker.mockReturnValue(row(now - 5_000));
    expect(
      __test__.shouldTerminateUnresponsiveWorker({
        worker,
        failingForMs: 10 * 60_000,
        now,
        processState: () => "D",
      }),
    ).toBe(false);
  });

  it("does not kill a worker blocked on I/O", () => {
    mockGetAcpWorker.mockReturnValue(row(now - 120_000));
    expect(
      __test__.shouldTerminateUnresponsiveWorker({
        worker,
        failingForMs: 120_000,
        now,
        processState: () => "D",
      }),
    ).toBe(false);
  });

  it("measures probe failure from the first failed pass and resets on an answer", () => {
    expect(__test__.noteWorkerControlProbe(worker, false, 10_000)).toBe(0);
    expect(__test__.noteWorkerControlProbe(worker, false, 25_000)).toBe(15_000);
    expect(__test__.noteWorkerControlProbe(worker, true, 27_000)).toBe(0);
    expect(__test__.noteWorkerControlProbe(worker, false, 29_000)).toBe(0);
    __test__.forgetWorkerControlProbes([]);
    expect(__test__.noteWorkerControlProbe(worker, false, 40_000)).toBe(0);
    __test__.noteWorkerControlProbe(worker, true);
  });

  it("does not let a later worker with the same pid inherit failures", () => {
    const earlier = { ...worker, start_time_ticks: "100" };
    const later = { ...worker, start_time_ticks: "200" };
    expect(__test__.noteWorkerControlProbe(earlier, false, 10_000)).toBe(0);
    expect(__test__.noteWorkerControlProbe(earlier, false, 25_000)).toBe(
      15_000,
    );
    expect(__test__.noteWorkerControlProbe(earlier, false, 40_000)).toBe(
      30_000,
    );
    __test__.forgetWorkerControlProbes([later]);
    expect(__test__.noteWorkerControlProbe(later, false, 41_000)).toBe(0);
    expect(__test__.noteWorkerControlProbe(later, false, 45_000)).toBe(4_000);
    __test__.noteWorkerControlProbe(later, true);
  });

  it.each([
    ["D", false],
    ["S", true],
  ])(
    "reconciliation kills a stalled, silent worker only when it is not blocked on I/O (state %s)",
    async (state, killed) => {
      jest.useFakeTimers({ now: 1_000_000 });
      const entryPoint =
        "/opt/cocalc/project-host/bundles/current/main/index.js";
      configureProjectHostAcpWorkerLauncher({ entryPoint });
      const pid = 1301;
      let alive = true;
      jest.spyOn(fs, "readdirSync").mockReturnValue([String(pid)] as any);
      jest.spyOn(fs, "readFileSync").mockImplementation((filename) => {
        if (String(filename).endsWith("/environ")) {
          return [
            "COCALC_PROJECT_HOST_ACP_WORKER=1",
            "COCALC_PROJECT_HOST_ACP_WORKER_CAPABILITY=rolling-v1",
            "COCALC_PROJECT_HOST_ACP_WORKER_STARTED_AT=1000",
            "COCALC_ACP_INSTANCE_ID=worker-blocked",
            "PROJECT_HOST_ID=host-1",
          ].join("\0");
        }
        if (String(filename).endsWith("/cmdline")) {
          return [process.execPath, entryPoint].join("\0");
        }
        if (String(filename).endsWith("/stat")) {
          return `${pid} (node) ${[state, ...Array(18).fill("0"), "4242"].join(" ")}`;
        }
        throw new Error(`Unexpected read: ${filename}`);
      });
      jest.spyOn(fs, "rmSync").mockImplementation(() => {});
      const kill = jest
        .spyOn(process, "kill")
        .mockImplementation((_pid, signal) => {
          if (signal === 0) {
            if (!alive) throw new Error("ESRCH");
            return true;
          }
          alive = false;
          return true;
        });
      jest
        .mocked(getProjectHostConatClient)
        .mockReturnValue(connectedClient() as any);
      // The control channel is silent; the heartbeat is old and a queued
      // backlog has made no progress: every stall test points at the worker.
      jest.mocked(acpDaemonControlClient).mockImplementation(
        () =>
          ({
            health: async () => {
              throw new Error("timeout");
            },
            requestDrain: jest.fn(),
          }) as any,
      );
      mockGetAcpWorker.mockReturnValue({
        worker_id: "worker-blocked",
        host_id: "host-1",
        pid,
        state: "active",
        started_at: 1_000,
        last_heartbeat_at: 500_000,
        last_seen_running_jobs: 0,
        last_queue_progress_at: 500_000,
      } as any);
      mockOldestClaimableQueuedAcpJobTimestamp.mockReturnValue(500_000);

      const first = __test__.reconcileProjectHostAcpWorkers();
      await jest.advanceTimersByTimeAsync(5_000);
      await first;
      jest.setSystemTime(1_040_000);
      const second = __test__.reconcileProjectHostAcpWorkers();
      await jest.advanceTimersByTimeAsync(5_000);
      await second;

      const terminated = kill.mock.calls.some(([, signal]) => signal !== 0);
      expect(terminated).toBe(killed);
    },
  );

  it("ends a run of failures when the supervisor could not probe", () => {
    const quiet = { ...worker, start_time_ticks: "300" };
    expect(__test__.noteWorkerControlProbe(quiet, "failed", 10_000)).toBe(0);
    expect(__test__.noteWorkerControlProbe(quiet, "failed", 25_000)).toBe(
      15_000,
    );
    expect(__test__.noteWorkerControlProbe(quiet, "inconclusive", 27_000)).toBe(
      0,
    );
    expect(__test__.workerControlFailingForMs(quiet, 27_000)).toBeUndefined();
    // The bound needs fresh failures once the supervisor can probe again.
    expect(__test__.noteWorkerControlProbe(quiet, "failed", 29_000)).toBe(0);
    expect(__test__.noteWorkerControlProbe(quiet, "failed", 39_000)).toBe(
      10_000,
    );
    __test__.noteWorkerControlProbe(quiet, "answered");
  });

  it("does not join failures that are further apart than the probe cadence", () => {
    const paused = { ...worker, start_time_ticks: "400" };
    expect(__test__.noteWorkerControlProbe(paused, "failed", 10_000)).toBe(0);
    expect(__test__.noteWorkerControlProbe(paused, "failed", 20_000)).toBe(
      10_000,
    );
    // The supervisor itself stood still for minutes.
    expect(__test__.noteWorkerControlProbe(paused, "failed", 320_000)).toBe(0);
    expect(__test__.workerControlFailingForMs(paused, 325_000)).toBe(0);
    expect(__test__.noteWorkerControlProbe(paused, "failed", 330_000)).toBe(
      10_000,
    );
    // A run whose latest failure is old is not current.
    expect(
      __test__.workerControlFailingForMs(paused, 330_000 + 21_000),
    ).toBeUndefined();
    __test__.noteWorkerControlProbe(paused, "answered");
  });

  it("probes only with a connected, signed-in supervisor client", () => {
    const client = jest.mocked(getProjectHostConatClient);
    client.mockReturnValue(connectedClient() as any);
    expect(__test__.readyProbeClient()).toBeDefined();
    client.mockReturnValue({
      ...connectedClient(),
      isConnected: () => false,
    } as any);
    expect(__test__.readyProbeClient()).toBeUndefined();
    client.mockReturnValue({ isConnected: () => true } as any);
    expect(__test__.readyProbeClient()).toBeUndefined();
    client.mockReturnValue({
      isConnected: () => true,
      info: { user: { error: "not signed in" } },
    } as any);
    expect(__test__.readyProbeClient()).toBeUndefined();
    client.mockReturnValue(undefined as any);
    expect(__test__.readyProbeClient()).toBeUndefined();
    client.mockImplementation(() => {
      throw new Error("no conat client");
    });
    expect(__test__.readyProbeClient()).toBeUndefined();
    client.mockReset();
  });

  describe("through reconciliation", () => {
    const pid = 1302;
    const workerId = "worker-heartbeating";
    let alive: boolean;
    let kill: jest.SpyInstance;

    beforeEach(() => {
      jest.useFakeTimers({ now: 1_000_000 });
      const entryPoint =
        "/opt/cocalc/project-host/bundles/current/main/index.js";
      configureProjectHostAcpWorkerLauncher({ entryPoint });
      alive = true;
      jest.spyOn(fs, "readdirSync").mockReturnValue([String(pid)] as any);
      jest.spyOn(fs, "readFileSync").mockImplementation((filename) => {
        if (String(filename).endsWith("/environ")) {
          return [
            "COCALC_PROJECT_HOST_ACP_WORKER=1",
            "COCALC_PROJECT_HOST_ACP_WORKER_CAPABILITY=rolling-v1",
            "COCALC_PROJECT_HOST_ACP_WORKER_STARTED_AT=1000",
            `COCALC_ACP_INSTANCE_ID=${workerId}`,
            "PROJECT_HOST_ID=host-1",
          ].join("\0");
        }
        if (String(filename).endsWith("/cmdline")) {
          return [process.execPath, entryPoint].join("\0");
        }
        if (String(filename).endsWith("/stat")) {
          return `${pid} (node) ${["S", ...Array(18).fill("0"), "4343"].join(" ")}`;
        }
        throw new Error(`Unexpected read: ${filename}`);
      });
      jest.spyOn(fs, "rmSync").mockImplementation(() => {});
      kill = jest.spyOn(process, "kill").mockImplementation((_pid, signal) => {
        if (signal === 0) {
          if (!alive) throw new Error("ESRCH");
          return true;
        }
        alive = false;
        return true;
      });
    });

    afterEach(() => {
      jest.mocked(getProjectHostConatClient).mockReset();
      jest.mocked(acpDaemonControlClient).mockReset();
      // These tests reuse one worker process and restart the clock: a run of
      // failures from one test must not carry into the next.
      __test__.forgetWorkerControlProbes([]);
    });

    function workerRow({ heartbeatAt }: { heartbeatAt: number }) {
      return {
        worker_id: workerId,
        host_id: "host-1",
        pid,
        state: "active",
        started_at: 1_000,
        last_heartbeat_at: heartbeatAt,
        last_seen_running_jobs: 0,
        last_queue_progress_at: 1_000,
      } as any;
    }

    function silentWorker() {
      const health = jest.fn(async () => {
        throw new Error("timeout");
      });
      jest
        .mocked(acpDaemonControlClient)
        .mockImplementation(() => ({ health, requestDrain: jest.fn() }) as any);
      return health;
    }

    async function reconcileAt(
      times: number[],
      before: (at: number) => void = () => {},
    ) {
      for (const at of times) {
        jest.setSystemTime(at);
        before(at);
        const pass = __test__.reconcileProjectHostAcpWorkers();
        await jest.advanceTimersByTimeAsync(5_000);
        await pass;
      }
    }

    const killed = () => kill.mock.calls.some(([, signal]) => signal !== 0);
    // Passes every 15 s for 6 min 45 s: past the 5 min bound.
    const everyFifteenSeconds = Array.from(
      { length: 28 },
      (_, i) => 1_000_000 + i * 15_000,
    );

    it.each([
      ["connected", () => connectedClient(), true],
      [
        "disconnected",
        () => ({ ...connectedClient(), isConnected: () => false }),
        false,
      ],
      [
        "not signed in",
        () => ({
          isConnected: () => true,
          info: { user: { error: "denied" } },
        }),
        false,
      ],
      [
        "unavailable",
        () => {
          throw new Error("no conat client");
        },
        false,
      ],
    ])(
      "replaces a heartbeating worker holding a lease past the bound only if the supervisor's client is %s and ready",
      async (_label, client, expected) => {
        jest
          .mocked(getProjectHostConatClient)
          .mockImplementation(client as any);
        const health = silentWorker();
        mockCountRunningAcpTurnLeasesForWorker.mockReturnValue(1);
        mockGetAcpWorker.mockImplementation(() =>
          workerRow({ heartbeatAt: Date.now() }),
        );
        await reconcileAt(everyFifteenSeconds);
        expect(killed()).toBe(expected);
        // An unready supervisor does not even send the probe.
        if (!expected) expect(health).not.toHaveBeenCalled();
      },
    );

    it("does not count failures across a long pause of the supervisor", async () => {
      jest
        .mocked(getProjectHostConatClient)
        .mockReturnValue(connectedClient() as any);
      silentWorker();
      mockCountRunningAcpTurnLeasesForWorker.mockReturnValue(1);
      mockGetAcpWorker.mockImplementation(() =>
        workerRow({ heartbeatAt: Date.now() }),
      );
      await reconcileAt([1_000_000, 1_200_000, 1_400_000]);
      expect(killed()).toBe(false);
    });

    it.each([
      ["drops and reconnects with a new connection", ["drop", "id"]],
      ["reconnects with a new connection id", ["id"]],
      ["reports a disconnect", ["drop"]],
    ])(
      "does not count a miss when the client %s during the probe",
      async (_label, events) => {
        const client: any = new EventEmitter();
        client.isConnected = () => true;
        client.info = { user: {} };
        client.conn = { id: "conn-1" };
        jest.mocked(getProjectHostConatClient).mockReturnValue(client);
        let interruptNext = false;
        const health = jest.fn(async () => {
          if (interruptNext) {
            // The same client object drops and is back, and ready, by the
            // time the request times out.
            if (events.includes("drop")) client.emit("disconnected");
            if (events.includes("id")) client.conn = { id: "conn-2" };
          }
          throw new Error("timeout");
        });
        jest
          .mocked(acpDaemonControlClient)
          .mockImplementation(
            () => ({ health, requestDrain: jest.fn() }) as any,
          );
        mockCountRunningAcpTurnLeasesForWorker.mockReturnValue(1);
        mockGetAcpWorker.mockImplementation(() =>
          workerRow({ heartbeatAt: Date.now() }),
        );
        // Genuine misses every 15 s through 285 s: still inside the bound.
        await reconcileAt(
          everyFifteenSeconds.filter((at) => at < 1_000_000 + 300_000),
        );
        expect(killed()).toBe(false);
        // At 300 s the probe fails across a reconnect.
        interruptNext = true;
        await reconcileAt([1_000_000 + 300_000]);
        expect(killed()).toBe(false);
        expect(client.listenerCount("disconnected")).toBe(0);
        expect(client.listenerCount("closed")).toBe(0);
      },
    );

    it("counts a miss on a stable connection toward the bound", async () => {
      const client: any = new EventEmitter();
      client.isConnected = () => true;
      client.info = { user: {} };
      client.conn = { id: "conn-1" };
      jest.mocked(getProjectHostConatClient).mockReturnValue(client);
      silentWorker();
      mockCountRunningAcpTurnLeasesForWorker.mockReturnValue(1);
      mockGetAcpWorker.mockImplementation(() =>
        workerRow({ heartbeatAt: Date.now() }),
      );
      await reconcileAt(
        everyFifteenSeconds.filter((at) => at <= 1_000_000 + 300_000),
      );
      expect(killed()).toBe(true);
    });

    it("counts a successful stall-confirmation probe as an answer", async () => {
      jest
        .mocked(getProjectHostConatClient)
        .mockReturnValue(connectedClient() as any);
      // The pass's own probe always misses. Only the stall confirmation, in
      // the pass at 300 s, gets through, and it reports a new running turn.
      let confirmationAnswers = false;
      const health = jest.fn(async () => {
        if (confirmationAnswers && health.mock.calls.length % 2 === 0) {
          return {
            worker_id: workerId,
            state: "active",
            started_at: 1_000,
            last_queue_progress_at: 1_000,
            running_turn_leases: 1,
          };
        }
        throw new Error("timeout");
      });
      jest
        .mocked(acpDaemonControlClient)
        .mockImplementation(() => ({ health, requestDrain: jest.fn() }) as any);
      // A stale heartbeat: only the lease protects the worker.
      mockGetAcpWorker.mockImplementation(() =>
        workerRow({ heartbeatAt: 1_000 }),
      );
      const firstPhase = everyFifteenSeconds.filter(
        (at) => at < 1_000_000 + 300_000,
      );
      mockCountRunningAcpTurnLeasesForWorker.mockReturnValue(1);
      await reconcileAt(firstPhase);
      expect(killed()).toBe(false);

      // At 300 s the old lease is gone and an old backlog makes the worker
      // look queue-stalled. Its confirmation probe answers with a new lease,
      // so the stall kill is deferred.
      health.mockClear();
      confirmationAnswers = true;
      mockCountRunningAcpTurnLeasesForWorker.mockReturnValue(0);
      mockOldestClaimableQueuedAcpJobTimestamp.mockReturnValue(1_000);
      await reconcileAt([1_000_000 + 300_000]);
      expect(health).toHaveBeenCalledTimes(2);
      expect(killed()).toBe(false);

      // 10 s later the lease is visible and one probe misses. The worker
      // answered 10 s ago, so this is not five minutes of failure.
      confirmationAnswers = false;
      mockCountRunningAcpTurnLeasesForWorker.mockReturnValue(1);
      mockOldestClaimableQueuedAcpJobTimestamp.mockReturnValue(undefined);
      await reconcileAt([1_000_000 + 310_000]);
      expect(killed()).toBe(false);
    });
  });

  it("reads the kernel state of a process", () => {
    expect(["R", "S"]).toContain(__test__.readProcessState(process.pid));
    expect(__test__.readProcessState(2 ** 31 - 2)).toBeUndefined();
  });
});

describe("zero unresponsive thresholds", () => {
  const pid = 1303;
  const workerId = "worker-zero";
  const probeFailureEnv = "COCALC_ACP_WORKER_UNRESPONSIVE_PROBE_FAILURE_MS";

  afterEach(() => {
    delete process.env[probeFailureEnv];
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  // A fresh copy of the supervisor, with the probe-failure threshold at 0.
  function loadWithZeroThreshold() {
    let loaded: any;
    process.env[probeFailureEnv] = "0";
    jest.isolateModules(() => {
      loaded = {
        manager: require("./hub/acp/worker-manager"),
        workers: require("@cocalc/lite/hub/sqlite/acp-workers"),
        runtime: require("./runtime-client"),
        control: require("@cocalc/conat/ai/acp/daemon-control"),
      };
    });
    delete process.env[probeFailureEnv];
    return loaded;
  }

  it.each([
    ["throws", { client: "throws" }, false],
    ["is disconnected", { client: "disconnected" }, false],
    [
      "is ready but the worker has no host id",
      { client: "ready", noHost: true },
      false,
    ],
    ["is ready and the probe really misses", { client: "ready" }, true],
  ])(
    "with a zero threshold, a stale idle worker is killed on the first pass only after a real miss (client %s)",
    async (_label, { client, noHost }: any, expected) => {
      jest.useFakeTimers({ now: 1_000_000 });
      const loaded = loadWithZeroThreshold();
      const entryPoint =
        "/opt/cocalc/project-host/bundles/current/main/index.js";
      loaded.manager.configureProjectHostAcpWorkerLauncher({ entryPoint });
      let alive = true;
      jest.spyOn(fs, "readdirSync").mockReturnValue([String(pid)] as any);
      jest.spyOn(fs, "readFileSync").mockImplementation((filename) => {
        if (String(filename).endsWith("/environ")) {
          return [
            "COCALC_PROJECT_HOST_ACP_WORKER=1",
            "COCALC_PROJECT_HOST_ACP_WORKER_CAPABILITY=rolling-v1",
            "COCALC_PROJECT_HOST_ACP_WORKER_STARTED_AT=1000",
            `COCALC_ACP_INSTANCE_ID=${workerId}`,
            ...(noHost ? [] : ["PROJECT_HOST_ID=host-1"]),
          ].join("\0");
        }
        if (String(filename).endsWith("/cmdline")) {
          return [process.execPath, entryPoint].join("\0");
        }
        if (String(filename).endsWith("/stat")) {
          return `${pid} (node) ${["S", ...Array(18).fill("0"), "4444"].join(" ")}`;
        }
        throw new Error(`Unexpected read: ${filename}`);
      });
      jest.spyOn(fs, "rmSync").mockImplementation(() => {});
      const kill = jest
        .spyOn(process, "kill")
        .mockImplementation((_pid, signal) => {
          if (signal === 0) {
            if (!alive) throw new Error("ESRCH");
            return true;
          }
          alive = false;
          return true;
        });
      loaded.runtime.getProjectHostConatClient.mockImplementation(() => {
        if (client === "throws") throw new Error("no conat client");
        return {
          isConnected: () => client === "ready",
          info: { user: {} },
        };
      });
      const health = jest.fn(async () => {
        throw new Error("timeout");
      });
      loaded.control.acpDaemonControlClient.mockImplementation(() => ({
        health,
        requestDrain: jest.fn(),
      }));
      // Stale heartbeat, no lease, no backlog: nothing protects the worker.
      loaded.workers.getAcpWorker.mockReturnValue({
        worker_id: workerId,
        host_id: "host-1",
        pid,
        state: "active",
        started_at: 1_000,
        last_heartbeat_at: 1_000,
        last_seen_running_jobs: 0,
        last_queue_progress_at: 1_000,
      });

      const pass = loaded.manager.__test__.reconcileProjectHostAcpWorkers();
      await jest.advanceTimersByTimeAsync(5_000);
      await pass;

      expect(kill.mock.calls.some(([, signal]) => signal !== 0)).toBe(expected);
      expect(health).toHaveBeenCalledTimes(expected ? 1 : 0);
    },
  );
});

describe("ACP worker millisecond settings", () => {
  const name = "COCALC_ACP_WORKER_TEST_ONLY_MS";
  afterEach(() => {
    delete process.env[name];
  });

  it.each([
    [undefined, 300_000],
    ["", 300_000],
    ["  ", 300_000],
    ["NaN", 300_000],
    ["five minutes", 300_000],
    ["5m", 300_000],
    ["Infinity", 300_000],
    ["1000", 30_000],
    ["600000", 600_000],
  ])("reads %p as %p (default 300000, floor 30000)", (raw, expected) => {
    if (raw === undefined) delete process.env[name];
    else process.env[name] = raw;
    expect(__test__.envMs(name, 300_000, 30_000)).toBe(expected);
  });
});

describe("queue-stalled ACP workers", () => {
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  const worker = {
    pid: 1101,
    env: {
      COCALC_ACP_INSTANCE_ID: "worker-stalled",
      COCALC_PROJECT_HOST_ACP_WORKER_STARTED_AT: "1000",
    },
    cmdline: ["project-host:acp-worker"],
  };

  it("terminates stale backlog when the worker has no live turn lease and no queue progress", () => {
    mockOldestClaimableQueuedAcpJobTimestamp.mockReturnValue(10_000);

    expect(
      __test__.shouldTerminateQueueStalledWorker({
        worker: worker as any,
        status: {
          worker_id: "worker-stalled",
          started_at: 1_000,
          last_queue_progress_at: 10_000,
          running_turn_leases: 0,
        } as any,
        now: 200_000,
        stallMs: 60_000,
      }),
    ).toBe(true);
  });

  it("does not terminate while backlog is still inside the stall grace period", () => {
    mockOldestClaimableQueuedAcpJobTimestamp.mockReturnValue(170_000);

    expect(
      __test__.shouldTerminateQueueStalledWorker({
        worker: worker as any,
        status: {
          worker_id: "worker-stalled",
          started_at: 1_000,
          last_queue_progress_at: 10_000,
          running_turn_leases: 0,
        } as any,
        now: 200_000,
        stallMs: 60_000,
      }),
    ).toBe(false);
  });

  it("only counts queue entries claimable by an active worker", () => {
    mockOldestClaimableQueuedAcpJobTimestamp.mockReturnValue(undefined);

    expect(
      __test__.shouldTerminateQueueStalledWorker({
        worker: worker as any,
        status: {
          worker_id: "worker-stalled",
          state: "active",
          started_at: 1_000,
          last_queue_progress_at: 10_000,
          running_turn_leases: 0,
        } as any,
        now: 200_000,
        stallMs: 60_000,
      }),
    ).toBe(false);
    expect(mockOldestClaimableQueuedAcpJobTimestamp).toHaveBeenCalledWith({
      worker_id: "worker-stalled",
      include_unassigned: true,
      known_worker_ids: [],
      reclaimable_worker_ids: [],
    });
  });

  it("counts queue affinity owned by a stopped worker as reclaimable", () => {
    mockListAcpWorkers.mockReturnValue([
      {
        worker_id: "worker-stopped",
        state: "stopped",
        started_at: 1_000,
        last_heartbeat_at: 1_000,
      } as any,
    ]);

    __test__.shouldTerminateQueueStalledWorker({
      worker: worker as any,
      status: {
        worker_id: "worker-stalled",
        state: "active",
        started_at: 1_000,
        last_queue_progress_at: 10_000,
        running_turn_leases: 0,
      } as any,
      now: 200_000,
      stallMs: 60_000,
    });

    expect(mockOldestClaimableQueuedAcpJobTimestamp).toHaveBeenCalledWith({
      worker_id: "worker-stalled",
      include_unassigned: true,
      known_worker_ids: ["worker-stopped"],
      reclaimable_worker_ids: ["worker-stopped"],
    });
  });

  it("counts queue affinity owned by a stale worker without a live pid", () => {
    mockListAcpWorkers.mockReturnValue([
      {
        worker_id: "worker-stale",
        state: "active",
        started_at: 1_000,
        last_heartbeat_at: 100_000,
        pid: null,
      } as any,
    ]);

    __test__.shouldTerminateQueueStalledWorker({
      worker: worker as any,
      status: {
        worker_id: "worker-stalled",
        state: "active",
        started_at: 1_000,
        last_queue_progress_at: 10_000,
        running_turn_leases: 0,
      } as any,
      now: 200_000,
      stallMs: 60_000,
    });

    expect(mockOldestClaimableQueuedAcpJobTimestamp).toHaveBeenCalledWith({
      worker_id: "worker-stalled",
      include_unassigned: true,
      known_worker_ids: ["worker-stale"],
      reclaimable_worker_ids: ["worker-stale"],
    });
  });

  it("preserves stale affinity while its pid is alive inside recovery grace", () => {
    jest.spyOn(process, "kill").mockImplementation(() => true);
    mockListAcpWorkers.mockReturnValue([
      {
        worker_id: "worker-recovering",
        state: "active",
        started_at: 1_000,
        last_heartbeat_at: 100_000,
        pid: 2202,
      } as any,
    ]);

    __test__.shouldTerminateQueueStalledWorker({
      worker: worker as any,
      status: {
        worker_id: "worker-stalled",
        state: "active",
        started_at: 1_000,
        last_queue_progress_at: 10_000,
        running_turn_leases: 0,
      } as any,
      now: 200_000,
      stallMs: 60_000,
    });

    expect(mockOldestClaimableQueuedAcpJobTimestamp).toHaveBeenCalledWith({
      worker_id: "worker-stalled",
      include_unassigned: true,
      known_worker_ids: ["worker-recovering"],
      reclaimable_worker_ids: [],
    });
  });

  it("does not assign unpinned queue entries to a draining worker", () => {
    mockOldestClaimableQueuedAcpJobTimestamp.mockReturnValue(undefined);

    expect(
      __test__.shouldTerminateQueueStalledWorker({
        worker: worker as any,
        status: {
          worker_id: "worker-stalled",
          state: "draining",
          started_at: 1_000,
          last_queue_progress_at: 10_000,
          running_turn_leases: 0,
        } as any,
        now: 200_000,
        stallMs: 60_000,
      }),
    ).toBe(false);
    expect(mockOldestClaimableQueuedAcpJobTimestamp).toHaveBeenCalledWith({
      worker_id: "worker-stalled",
      include_unassigned: false,
    });
  });

  it("leaves stopped workers to the normal stopped-worker cleanup", () => {
    mockOldestClaimableQueuedAcpJobTimestamp.mockReturnValue(10_000);

    expect(
      __test__.shouldTerminateQueueStalledWorker({
        worker: worker as any,
        status: {
          worker_id: "worker-stalled",
          state: "stopped",
          started_at: 1_000,
          last_queue_progress_at: 10_000,
          running_turn_leases: 0,
        } as any,
        now: 200_000,
        stallMs: 60_000,
      }),
    ).toBe(false);
    expect(mockOldestClaimableQueuedAcpJobTimestamp).not.toHaveBeenCalled();
  });

  it("does not terminate immediately after a long-running job completes", () => {
    mockOldestClaimableQueuedAcpJobTimestamp.mockReturnValue(10_000);
    mockLatestAcpJobUpdateForWorker.mockReturnValue(199_000);

    expect(
      __test__.shouldTerminateQueueStalledWorker({
        worker: worker as any,
        status: {
          worker_id: "worker-stalled",
          started_at: 1_000,
          last_queue_progress_at: 10_000,
          running_turn_leases: 0,
        } as any,
        now: 200_000,
        stallMs: 60_000,
      }),
    ).toBe(false);
    expect(mockLatestAcpJobUpdateForWorker).toHaveBeenCalledWith(
      "worker-stalled",
    );
  });

  it("does not terminate after execution settles but before its job transition", () => {
    mockOldestClaimableQueuedAcpJobTimestamp.mockReturnValue(10_000);

    expect(
      __test__.shouldTerminateQueueStalledWorker({
        worker: worker as any,
        status: {
          worker_id: "worker-stalled",
          started_at: 1_000,
          last_queue_progress_at: 199_000,
          running_turn_leases: 0,
        } as any,
        now: 200_000,
        stallMs: 60_000,
      }),
    ).toBe(false);
  });

  it("does not attribute another worker's running turn to the replacement worker", () => {
    expect(
      __test__.shouldTerminateQueueStalledWorker({
        worker: worker as any,
        status: {
          worker_id: "worker-stalled",
          started_at: 1_000,
          last_queue_progress_at: 10_000,
          running_turn_leases: 0,
        } as any,
        now: 200_000,
        stallMs: 60_000,
      }),
    ).toBe(false);
  });

  it("terminates a worker that owns a stale running job without a turn lease", () => {
    mockListRunningAcpJobsByWorker.mockReturnValue([
      {
        worker_id: "worker-stalled",
        updated_at: 10_000,
        created_at: 10_000,
        request_json: "{}",
      } as any,
    ]);

    expect(
      __test__.shouldTerminateQueueStalledWorker({
        worker: worker as any,
        status: {
          worker_id: "worker-stalled",
          started_at: 1_000,
          last_queue_progress_at: 10_000,
          running_turn_leases: 0,
        } as any,
        now: 200_000,
        stallMs: 60_000,
      }),
    ).toBe(true);
  });

  it("does not terminate a worker that owns a live running turn lease", () => {
    mockOldestClaimableQueuedAcpJobTimestamp.mockReturnValue(10_000);
    mockCountRunningAcpTurnLeasesForWorker.mockReturnValue(1);

    expect(
      __test__.shouldTerminateQueueStalledWorker({
        worker: worker as any,
        status: {
          worker_id: "worker-stalled",
          started_at: 1_000,
          last_queue_progress_at: 10_000,
          running_turn_leases: 0,
        } as any,
        now: 200_000,
        stallMs: 60_000,
      }),
    ).toBe(false);
  });

  it("does not terminate a queue-stalled worker with a background terminal", () => {
    mockOldestClaimableQueuedAcpJobTimestamp.mockReturnValue(10_000);

    expect(
      __test__.shouldTerminateQueueStalledWorker({
        worker: worker as any,
        status: {
          worker_id: "worker-stalled",
          started_at: 1_000,
          last_queue_progress_at: 10_000,
          running_turn_leases: 0,
          background_terminal_processes: 1,
        } as any,
        now: 200_000,
        stallMs: 60_000,
      }),
    ).toBe(false);
  });

  it("cancels termination when execution settles during confirmation", async () => {
    jest.spyOn(Date, "now").mockReturnValue(200_000);
    mockOldestClaimableQueuedAcpJobTimestamp.mockReturnValue(10_000);
    mockGetAcpWorker.mockReturnValue({
      worker_id: "worker-stalled",
      pid: worker.pid,
      state: "active",
      started_at: 1_000,
      last_heartbeat_at: 199_000,
      last_queue_progress_at: 199_000,
    } as any);

    const result = await __test__.confirmQueueStalledWorkerTermination({
      worker: worker as any,
      sleep: async () => {},
      readStatus: async () =>
        ({
          worker_id: "worker-stalled",
          started_at: 1_000,
          last_queue_progress_at: 10_000,
          running_turn_leases: 0,
        }) as any,
      isAlive: () => true,
    });

    expect(result.confirmed).toBe(false);
  });

  it("confirms termination when the worker remains stalled", async () => {
    jest.spyOn(Date, "now").mockReturnValue(200_000);
    mockOldestClaimableQueuedAcpJobTimestamp.mockReturnValue(10_000);
    mockGetAcpWorker.mockReturnValue({
      worker_id: "worker-stalled",
      pid: worker.pid,
      state: "active",
      started_at: 1_000,
      last_heartbeat_at: 199_000,
      last_queue_progress_at: 10_000,
    } as any);

    const result = await __test__.confirmQueueStalledWorkerTermination({
      worker: worker as any,
      sleep: async () => {},
      readStatus: async () =>
        ({
          worker_id: "worker-stalled",
          started_at: 1_000,
          last_queue_progress_at: 10_000,
          running_turn_leases: 0,
        }) as any,
      isAlive: () => true,
    });

    expect(result.confirmed).toBe(true);
  });

  it.each(["delay", "status refresh"])(
    "keeps the healthy worker when the newer candidate exits during %s",
    async (exitDuring) => {
      jest.useFakeTimers({ now: 200_000 });
      const entryPoint =
        "/opt/cocalc/project-host/bundles/current/main/index.js";
      configureProjectHostAcpWorkerLauncher({ entryPoint });
      const healthyPid = 1100;
      const candidatePid = 1101;
      let candidateAlive = true;
      jest
        .spyOn(fs, "readdirSync")
        .mockReturnValue([String(healthyPid), String(candidatePid)] as any);
      jest.spyOn(fs, "readFileSync").mockImplementation((filename) => {
        const pid = Number(String(filename).split("/")[2]);
        if (String(filename).endsWith("/environ")) {
          return [
            "COCALC_PROJECT_HOST_ACP_WORKER=1",
            "COCALC_PROJECT_HOST_ACP_WORKER_CAPABILITY=rolling-v1",
            "COCALC_PROJECT_HOST_ACP_WORKER_STARTED_AT=1000",
            `COCALC_ACP_INSTANCE_ID=worker-${pid}`,
            "PROJECT_HOST_ID=host-1",
          ].join("\0");
        }
        if (String(filename).endsWith("/cmdline")) {
          return [process.execPath, entryPoint].join("\0");
        }
        if (String(filename).endsWith("/stat")) {
          return `${pid} (node) ${["S", ...Array(18).fill("0"), `${pid}`].join(
            " ",
          )}`;
        }
        throw new Error(`Unexpected read: ${filename}`);
      });
      jest.spyOn(fs, "writeFileSync").mockImplementation(() => {});
      jest.spyOn(fs, "rmSync").mockImplementation(() => {});
      const kill = jest
        .spyOn(process, "kill")
        .mockImplementation((pid, signal) => {
          if (signal !== 0) throw new Error("Unexpected worker termination");
          if (pid === candidatePid && !candidateAlive) throw new Error("ESRCH");
          return true;
        });
      const requestDrain = jest.fn(async () => ({ state: "draining" }));
      let candidateStatusReads = 0;
      jest.mocked(acpDaemonControlClient).mockImplementation(
        ({ worker_id }) =>
          ({
            health: async () => {
              if (worker_id === `worker-${candidatePid}`) {
                candidateStatusReads += 1;
                if (
                  exitDuring === "status refresh" &&
                  candidateStatusReads === 2
                ) {
                  candidateAlive = false;
                }
              }
              return {
                worker_id,
                state: "active",
                started_at: 1_000,
                last_queue_progress_at:
                  worker_id === `worker-${healthyPid}` ? 199_000 : 10_000,
                running_turn_leases: 0,
              };
            },
            requestDrain,
          }) as any,
      );
      mockOldestClaimableQueuedAcpJobTimestamp.mockReturnValue(10_000);

      const reconciliation = __test__.reconcileProjectHostAcpWorkers();
      if (exitDuring === "delay") {
        setTimeout(() => {
          candidateAlive = false;
        }, 500);
      }
      await jest.advanceTimersByTimeAsync(1_000);

      await expect(reconciliation).resolves.toBe(healthyPid);
      expect(requestDrain).not.toHaveBeenCalled();
      expect(kill.mock.calls.every(([, signal]) => signal === 0)).toBe(true);
    },
  );
});

describe("stale ACP worker row cleanup", () => {
  it("selects only stale rows without a matching observed worker process", () => {
    const rows = [
      {
        worker_id: "live-worker",
        pid: 1001,
        state: "active",
        started_at: 1_000,
        last_heartbeat_at: 95_000,
      },
      {
        worker_id: "dead-worker",
        pid: 1002,
        state: "active",
        started_at: 1_000,
        last_heartbeat_at: 10_000,
      },
      {
        worker_id: "recent-worker",
        pid: 1003,
        state: "active",
        started_at: 1_000,
        last_heartbeat_at: 98_000,
      },
      {
        worker_id: "same-pid-different-worker",
        pid: 1001,
        state: "active",
        started_at: 1_000,
        last_heartbeat_at: 10_000,
      },
      {
        worker_id: "already-stopped",
        pid: 1004,
        state: "stopped",
        started_at: 1_000,
        last_heartbeat_at: 10_000,
      },
    ] as any[];

    expect(
      __test__
        .staleAcpWorkerRowsToStop({
          rows,
          observedWorkers: [
            {
              pid: 1001,
              env: {
                COCALC_ACP_INSTANCE_ID: "live-worker",
              },
              cmdline: ["project-host:acp-worker"],
            },
          ] as any[],
          now: 100_000,
          staleMs: 15_000,
        })
        .map((row) => row.worker_id),
    ).toEqual(["dead-worker", "same-pid-different-worker"]);
  });
});

describe("workers started by Lite's starter", () => {
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it("ends them by pid and leaves the worker with the same id alone", async () => {
    jest.useFakeTimers({ now: 1_000_000 });
    const entryPoint = "/opt/cocalc/project-host/bundles/current/main/index.js";
    configureProjectHostAcpWorkerLauncher({ entryPoint });
    const real = 1401;
    const lite = 1402;
    const dead = new Set<number>();
    jest
      .spyOn(fs, "readdirSync")
      .mockReturnValue([String(real), String(lite)] as any);
    jest.spyOn(fs, "readFileSync").mockImplementation((filename) => {
      const name = String(filename);
      const pid = name.includes(`/${lite}/`) ? lite : real;
      if (name.endsWith("/environ")) {
        return [
          "COCALC_PROJECT_HOST_ACP_WORKER=1",
          "COCALC_PROJECT_HOST_ACP_WORKER_CAPABILITY=rolling-v1",
          "COCALC_PROJECT_HOST_ACP_WORKER_STARTED_AT=999000",
          "COCALC_ACP_INSTANCE_ID=worker-shared-id",
          "PROJECT_HOST_ID=host-1",
          ...(pid === lite ? ["COCALC_LITE_ACP_WORKER=1"] : []),
        ].join("\0");
      }
      if (name.endsWith("/status")) {
        return `Uid:\t${process.getuid?.()}\t0\t0\t0\nNSpid:\t7\n`;
      }
      if (name.endsWith("/cmdline")) {
        return [process.execPath, entryPoint].join("\0");
      }
      if (name.endsWith("/stat")) {
        return `${pid} (node) ${["S", ...Array(18).fill("0"), "4343"].join(" ")}`;
      }
      throw new Error(`Unexpected read: ${name}`);
    });
    jest.spyOn(fs, "rmSync").mockImplementation(() => {});
    jest.spyOn(fs, "writeFileSync").mockImplementation(() => {});
    const kill = jest
      .spyOn(process, "kill")
      .mockImplementation((pid, signal) => {
        if (signal === 0) {
          if (dead.has(Number(pid))) throw new Error("ESRCH");
          return true;
        }
        dead.add(Number(pid));
        return true;
      });

    // The real worker is in the middle of a turn.
    mockCountRunningAcpTurnLeasesForWorker.mockReturnValue(1);

    const pass = __test__.reconcileProjectHostAcpWorkers();
    await jest.advanceTimersByTimeAsync(5_000);
    await expect(pass).resolves.toBe(real);

    const signaled = kill.mock.calls.filter(([, signal]) => signal !== 0);
    expect(signaled).toEqual([[lite, "SIGTERM"]]);
    expect(mockStopAcpWorker).not.toHaveBeenCalled();
  });

  it("never gives their mark to a worker of its own", async () => {
    configureProjectHostAcpWorkerLauncher({
      entryPoint: "/opt/cocalc/project-host/bundles/current/main/index.js",
    });
    __test__.resetProjectHostAcpWorkerSpawnBackoff();
    setConatPassword("test-password");
    jest.spyOn(fs, "readdirSync").mockReturnValue([] as any);
    // No worker is recorded: the pid file of this machine isn't read.
    jest.spyOn(fs, "readFileSync").mockImplementation(() => {
      throw Error("ENOENT");
    });
    jest.spyOn(fs, "rmSync").mockImplementation(() => {});
    jest.spyOn(fs, "mkdirSync").mockImplementation((() => undefined) as any);
    jest.spyOn(fs, "openSync").mockReturnValue(99);
    jest.spyOn(fs, "closeSync").mockImplementation(() => {});
    jest.spyOn(fs, "writeFileSync").mockImplementation(() => {});
    const spawn = jest
      .spyOn(childProcess, "spawn")
      .mockReturnValue({ pid: 1403, unref: () => {} } as any);
    const before = process.env.COCALC_LITE_ACP_WORKER;
    process.env.COCALC_LITE_ACP_WORKER = "1";
    try {
      await expect(ensureProjectHostAcpWorkerRunning()).resolves.toBe(true);
    } finally {
      if (before === undefined) delete process.env.COCALC_LITE_ACP_WORKER;
      else process.env.COCALC_LITE_ACP_WORKER = before;
      __test__.resetProjectHostAcpWorkerSpawnBackoff();
    }
    const env = (spawn.mock.calls[0] as any[])[2].env;
    expect(env.COCALC_PROJECT_HOST_ACP_WORKER).toBe("1");
    expect(env.COCALC_LITE_ACP_WORKER).toBeUndefined();
  });
});

describe("overdue draining ACP workers", () => {
  const worker = {
    pid: 2001,
    env: {
      COCALC_ACP_INSTANCE_ID: "worker-draining",
    },
    cmdline: ["project-host:acp-worker"],
  };

  it("does not terminate before the parent drain deadline", () => {
    expect(
      shouldTerminateOverdueDrainingWorker({
        worker: worker as any,
        status: {
          state: "draining",
          exit_requested_at: 10_000,
          last_seen_running_jobs: 0,
          running_turn_leases: 0,
        } as any,
        now: 69_999,
        drainTerminateMs: 60_000,
      }),
    ).toBe(false);
  });

  it("terminates after the deadline when the worker owns no live work", () => {
    expect(
      shouldTerminateOverdueDrainingWorker({
        worker: worker as any,
        status: {
          state: "draining",
          exit_requested_at: 10_000,
          last_seen_running_jobs: 0,
          running_turn_leases: 0,
        } as any,
        now: 70_000,
        drainTerminateMs: 60_000,
      }),
    ).toBe(true);
  });

  it("uses database state when the worker control RPC is unavailable", () => {
    expect(
      shouldTerminateOverdueDrainingWorker({
        worker: worker as any,
        row: {
          state: "draining",
          exit_requested_at: 10_000,
          last_seen_running_jobs: 0,
        } as any,
        now: 70_000,
        drainTerminateMs: 60_000,
      }),
    ).toBe(true);
  });

  it("does not terminate a worker that still has running jobs", () => {
    expect(
      shouldTerminateOverdueDrainingWorker({
        worker: worker as any,
        status: {
          state: "draining",
          exit_requested_at: 10_000,
          last_seen_running_jobs: 1,
          running_turn_leases: 0,
        } as any,
        now: 70_000,
        drainTerminateMs: 60_000,
      }),
    ).toBe(false);
  });

  it("does not terminate a worker that still owns a running turn lease", () => {
    mockCountRunningAcpTurnLeasesForWorker.mockReturnValue(1);

    expect(
      shouldTerminateOverdueDrainingWorker({
        worker: worker as any,
        status: {
          state: "draining",
          exit_requested_at: 10_000,
          last_seen_running_jobs: 0,
          running_turn_leases: 0,
        } as any,
        now: 70_000,
        drainTerminateMs: 60_000,
      }),
    ).toBe(false);
  });

  it("does not terminate a worker that owns a background terminal", () => {
    expect(
      shouldTerminateOverdueDrainingWorker({
        worker: worker as any,
        status: {
          state: "draining",
          exit_requested_at: 10_000,
          last_seen_running_jobs: 0,
          running_turn_leases: 0,
          background_terminal_processes: 1,
        } as any,
        now: 70_000,
        drainTerminateMs: 60_000,
      }),
    ).toBe(false);
  });
});
