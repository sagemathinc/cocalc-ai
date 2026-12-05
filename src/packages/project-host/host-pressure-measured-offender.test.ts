/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A direct offender's stop is outside the episode's stop budget, but what it
// gives back counts toward the memory target: when it alone fills the gap,
// no ranked project is stopped (review, #1722).

process.env.COCALC_PROJECT_HOST_RESOURCE_PRESSURE_MODE = "enforce";

jest.mock("./pressure-policy", () => ({
  __esModule: true,
  getEffectivePressurePolicy: () => ({
    watchOnly: false,
    tokens: [],
    refreshFailures: 0,
  }),
}));
jest.mock("./sqlite/projects", () => ({ listProjectsByStates: jest.fn() }));
jest.mock("./sqlite/stop-policy", () => ({
  getProjectStopState: jest.fn(),
  listProjectStopPolicies: jest.fn(),
  upsertProjectStopState: jest.fn(),
}));
jest.mock("./project-workload-activity", () => ({
  ...jest.requireActual("./project-workload-activity"),
  sampleProjectWorkloads: jest.fn(async () => []),
}));

// Required after the environment is set (the mode is read at import).
const { startHostPressureController } =
  require("./host-pressure") as typeof import("./host-pressure");
const { listProjectsByStates } =
  require("./sqlite/projects") as typeof import("./sqlite/projects");
const { getProjectStopState, listProjectStopPolicies } =
  require("./sqlite/stop-policy") as typeof import("./sqlite/stop-policy");

const start = Date.parse("2026-12-03T12:00:00Z");
const minute = 60_000;
const GiB = 1024 ** 3;
const TOTAL = 64 * GiB;
const MAX_WATCHES = 2_097_152;

it("an offender that alone fills the memory gap is the only stop", async () => {
  jest.useFakeTimers({ now: start });
  const memory = new Map<string, number>([
    ["offender", 5 * GiB],
    ["free-a", GiB],
    ["free-b", GiB],
    ["free-c", GiB],
    ["free-d", GiB],
  ]);
  jest.mocked(getProjectStopState).mockReturnValue(undefined);
  jest.mocked(listProjectsByStates).mockReturnValue(
    [...memory.keys()].map((project_id) => ({
      project_id,
      state: "running",
    })) as any,
  );
  jest.mocked(listProjectStopPolicies).mockReturnValue(
    [...memory.keys()].map((project_id) => ({
      project_id,
      owner_account_id: "owner",
      shared_compute_priority: 0,
      authoritative_last_edited_ms: start - 120 * minute,
      policy_updated_ms: start,
      stop_override: "default",
    })) as any,
  );
  const largest = {
    project_id: "offender",
    sampled_at_ms: start,
    age_ms: 0,
    pids: 2,
    threads: 4,
    file_descriptors: 100,
    sockets: 10,
    inotify_instances: 10,
    inotify_watches: 2_000_000,
  };
  // 12 GiB available of 64: memory pressure, 4 GiB short of the watermark,
  // plus a direct inotify offender.
  const metrics: any = {
    memory_total_bytes: TOTAL,
    memory_available_bytes: 12 * GiB,
    memory_used_percent: 81.3,
    kernel_sysctls: {
      targets: {
        "fs.inotify.max_user_instances": 8192,
        "fs.inotify.max_user_watches": MAX_WATCHES,
      },
      values: {
        "fs.inotify.max_user_instances": 8192,
        "fs.inotify.max_user_watches": MAX_WATCHES,
      },
      ok: true,
      mismatches: [],
    },
    resource_pressure: {
      running_project_count: 5,
      sampled_project_count: 5,
      fresh_project_count: 5,
      stale_project_count: 0,
      missing_project_count: 0,
      truncated_project_count: 0,
      error_project_count: 0,
      total_pids: 10,
      total_threads: 20,
      total_file_descriptors: 500,
      total_sockets: 50,
      total_inotify_instances: 50,
      total_inotify_watches: 100,
      largest_inotify_instances: largest,
      largest_inotify_watches: largest,
    },
  };
  const stopProject = jest.fn(async (_opts: { project_id: string }) => {});
  const handle = startHostPressureController({
    refreshMetrics: async () => metrics,
    getCurrentMetrics: () => metrics,
    stopProject,
    readProjectMemory: async () => ({ ok: true, bytes: new Map(memory) }),
    readMemoryStall: async () => undefined,
    restartGraceMs: 0,
  });
  try {
    await jest.advanceTimersByTimeAsync(0);
    expect(handle.getCurrentState()?.reason).toContain("memory_");
    expect(stopProject.mock.calls.map(([opts]) => opts.project_id)).toEqual([
      "offender",
    ]);
  } finally {
    handle.stop();
    jest.useRealTimers();
  }
});
