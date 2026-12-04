/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A memory episode's budget never resets while memory stays pressured, even
// when another source (here a host inotify emergency, in signal mode) wins
// the published zone for longer than the 10 calm minutes (review, #1722).

process.env.COCALC_PROJECT_HOST_RESOURCE_PRESSURE_MODE = "signal";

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
const MiB = 1024 ** 2;
const GiB = 1024 ** 3;
const TOTAL = 64 * GiB;
const MAX_WATCHES = 2_097_152;

it("a non-memory emergency masking memory pressure does not end the memory episode", async () => {
  jest.useFakeTimers({ now: start });
  const running = new Map<string, number>(
    Array.from({ length: 40 }, (_, i) => [`p${i}`, 100 * MiB]),
  );
  const stopped: string[] = [];
  jest.mocked(getProjectStopState).mockReturnValue(undefined);
  jest.mocked(listProjectsByStates).mockImplementation(
    () =>
      [...running.keys()].map((project_id) => ({
        project_id,
        state: "running",
      })) as any,
  );
  jest.mocked(listProjectStopPolicies).mockImplementation(
    () =>
      [...running.keys()].map((project_id) => ({
        project_id,
        owner_account_id: "owner",
        shared_compute_priority: 0,
        authoritative_last_edited_ms: start - 120 * minute,
        policy_updated_ms: start,
        stop_override: "default",
      })) as any,
  );
  let freed = 0;
  let masked = false;
  const metrics = (): any => {
    // Memory stays in ordinary pressure throughout; stops help a little.
    const available = 6.5 * GiB + freed / 3;
    return {
      memory_total_bytes: TOTAL,
      memory_available_bytes: available,
      memory_used_percent:
        Math.round(((TOTAL - available) / TOTAL) * 1000) / 10,
      ...(masked
        ? {
            kernel_sysctls: {
              targets: { "fs.inotify.max_user_watches": MAX_WATCHES },
              values: { "fs.inotify.max_user_watches": MAX_WATCHES },
              ok: true,
              mismatches: [],
            },
            resource_pressure: {
              running_project_count: 1,
              sampled_project_count: 1,
              fresh_project_count: 1,
              stale_project_count: 0,
              missing_project_count: 0,
              truncated_project_count: 0,
              error_project_count: 0,
              total_pids: 1,
              total_threads: 1,
              total_file_descriptors: 1,
              total_sockets: 1,
              total_inotify_instances: 1,
              total_inotify_watches: MAX_WATCHES,
            },
          }
        : {}),
    };
  };
  const handle = startHostPressureController({
    refreshMetrics: async () => metrics(),
    getCurrentMetrics: metrics,
    stopProject: async ({ project_id }) => {
      freed += running.get(project_id) ?? 0;
      running.delete(project_id);
      stopped.push(project_id);
    },
    readProjectMemory: async () => ({ ok: true, bytes: new Map(running) }),
    readMemoryStall: async () => undefined,
    restartGraceMs: 0,
  });
  try {
    await jest.advanceTimersByTimeAsync(10 * minute);
    expect(stopped).toHaveLength(12);
    masked = true;
    await jest.advanceTimersByTimeAsync(11 * minute);
    expect(handle.getCurrentState()?.zone).toBe("emergency");
    masked = false;
    await jest.advanceTimersByTimeAsync(5 * minute);
    expect(stopped).toHaveLength(12);
    expect(handle.getCurrentState()?.reason).toContain("episode_budget_spent");
  } finally {
    handle.stop();
    jest.useRealTimers();
  }
});
