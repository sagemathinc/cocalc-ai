/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Memory pressure stops only what helps: free projects before paying ones,
// the ones that give back the most memory first, only enough to get back to
// the watermark, a bounded number per episode, nothing while stops don't free
// memory, and nothing under ordinary pressure right after a restart.

import type { HostCurrentMetrics } from "@cocalc/conat/hub/api/hosts";
import {
  memoryEpisodeBudgets,
  startHostPressureController,
} from "./host-pressure";
import { listProjectsByStates } from "./sqlite/projects";
import {
  getProjectStopState,
  listProjectStopPolicies,
} from "./sqlite/stop-policy";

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

const start = Date.parse("2026-12-03T12:00:00Z");
const minute = 60_000;
const MiB = 1024 ** 2;
const GiB = 1024 ** 3;
const TOTAL = 64 * GiB;

type Row = {
  id: string;
  priority: number;
  idleMinutes: number;
  bytes: number;
};

describe("measured memory pressure stops", () => {
  let running: Map<string, Row>;
  let stopped: string[];

  beforeEach(() => {
    jest.useFakeTimers({ now: start });
    jest.clearAllMocks();
    jest.mocked(getProjectStopState).mockReturnValue(undefined);
    running = new Map();
    stopped = [];
    jest.mocked(listProjectsByStates).mockImplementation(
      () =>
        [...running.keys()].map((project_id) => ({
          project_id,
          state: "running",
        })) as any,
    );
    jest.mocked(listProjectStopPolicies).mockImplementation(
      () =>
        [...running.values()].map((row) => ({
          project_id: row.id,
          owner_account_id: "owner",
          shared_compute_priority: row.priority,
          authoritative_last_edited_ms: start - row.idleMinutes * minute,
          policy_updated_ms: start,
          stop_override: "default",
        })) as any,
    );
  });

  afterEach(() => jest.useRealTimers());

  function add(rows: Row[]) {
    for (const row of rows) running.set(row.id, row);
  }

  // `available(freed)` is the host's available memory given the bytes the
  // stops so far gave back.
  function controller({
    available,
    restartGraceMs = 0,
  }: {
    available: (freedBytes: number) => number;
    restartGraceMs?: number;
  }) {
    let freed = 0;
    const metrics = (): HostCurrentMetrics => {
      const memory_available_bytes = available(freed);
      return {
        memory_total_bytes: TOTAL,
        memory_available_bytes,
        memory_used_percent:
          Math.round(((TOTAL - memory_available_bytes) / TOTAL) * 1000) / 10,
      };
    };
    const handle = startHostPressureController({
      refreshMetrics: async () => metrics(),
      getCurrentMetrics: metrics,
      stopProject: async ({ project_id }) => {
        freed += running.get(project_id)?.bytes ?? 0;
        running.delete(project_id);
        stopped.push(project_id);
      },
      readProjectMemory: async () => ({
        ok: true,
        bytes: new Map([...running.values()].map((r) => [r.id, r.bytes])),
      }),
      readMemoryStall: async () => undefined,
      restartGraceMs,
    });
    return handle;
  }

  async function runFor(ms: number) {
    await jest.advanceTimersByTimeAsync(0);
    await jest.advanceTimersByTimeAsync(ms);
  }

  it("stops nothing under ordinary pressure right after a restart, but acts in an emergency", async () => {
    add([{ id: "free", priority: 0, idleMinutes: 600, bytes: 2 * GiB }]);
    const pressure = controller({
      available: () => 12 * GiB,
      restartGraceMs: 10 * minute,
    });
    await runFor(5 * minute);
    expect(stopped).toEqual([]);
    expect(pressure.getCurrentState()?.reason).toContain("restart_grace");
    pressure.stop();

    const emergency = controller({
      available: () => 5 * GiB,
      restartGraceMs: 10 * minute,
    });
    await runFor(0);
    expect(stopped).toEqual(["free"]);
    emergency.stop();
  });

  it("stops free projects first, the largest first, and a paid one only after 6 h idle", async () => {
    add([
      { id: "free-small", priority: 0, idleMinutes: 120, bytes: 100 * MiB },
      { id: "free-big", priority: 0, idleMinutes: 90, bytes: 2 * GiB },
      { id: "free-tiny", priority: 0, idleMinutes: 300, bytes: 10 * MiB },
      { id: "paid-recent", priority: 2, idleMinutes: 120, bytes: 4 * GiB },
      { id: "paid-old", priority: 2, idleMinutes: 7 * 60, bytes: GiB },
    ]);
    // 12 GiB available of 64 (81%): 4 GiB short of the 25% watermark.
    const handle = controller({ available: () => 12 * GiB });
    await runFor(0);
    handle.stop();
    // free-tiny holds too little to be worth a stop; paid-recent isn't idle
    // long enough for a paying project.
    expect(stopped).toEqual(["free-big", "free-small", "paid-old"]);
  });

  it("stops only enough to get back to the watermark", async () => {
    add([
      { id: "a", priority: 0, idleMinutes: 120, bytes: 5 * GiB },
      { id: "b", priority: 0, idleMinutes: 120, bytes: GiB },
      { id: "c", priority: 0, idleMinutes: 120, bytes: GiB },
    ]);
    // 4 GiB short; each stop really frees what the project held.
    const handle = controller({ available: (freed) => 12 * GiB + freed });
    await runFor(2 * minute);
    handle.stop();
    expect(stopped).toEqual(["a"]);
  });

  it("budgets 10% of the running projects (at least 4), 25% in an emergency", () => {
    expect(memoryEpisodeBudgets(0)).toEqual({ pressure: 4, emergency: 4 });
    expect(memoryEpisodeBudgets(30)).toEqual({ pressure: 4, emergency: 8 });
    expect(memoryEpisodeBudgets(100)).toEqual({ pressure: 10, emergency: 25 });
    expect(memoryEpisodeBudgets(301)).toEqual({ pressure: 31, emergency: 76 });
  });

  // 100 running projects: a budget of 10.
  it("stops at most the episode budget, even when stops help a little", async () => {
    add(
      Array.from({ length: 100 }, (_, i) => ({
        id: `p${i}`,
        priority: 0,
        idleMinutes: 120,
        bytes: 100 * MiB,
      })),
    );
    // Deep in pressure; a third of what is stopped comes back, which counts
    // as progress, so only the budget limits the stops.
    const handle = controller({
      available: (freed) => 6.5 * GiB + freed / 3,
    });
    await runFor(10 * minute);
    const state = handle.getCurrentState();
    handle.stop();
    expect(stopped).toHaveLength(10);
    expect(state?.reason).toContain("episode_budget_spent");
  });

  it("stops stopping when stops do not free memory", async () => {
    add(
      Array.from({ length: 100 }, (_, i) => ({
        id: `p${i}`,
        priority: 0,
        idleMinutes: 120,
        bytes: 200 * MiB,
      })),
    );
    // The memory is held by something else: stops change nothing.
    const handle = controller({ available: () => 12 * GiB });
    await runFor(10 * minute);
    const state = handle.getCurrentState();
    handle.stop();
    expect(stopped).toHaveLength(8);
    expect(state?.reason).toContain("stops_not_freeing_memory");
  });

  it("an emergency whose stops do not free memory trickles one stop per 5 min", async () => {
    add(
      Array.from({ length: 60 }, (_, i) => ({
        id: `p${i}`,
        priority: 0,
        idleMinutes: 120,
        bytes: 200 * MiB,
      })),
    );
    const handle = controller({ available: () => 5 * GiB });
    // Rounds of 8 and 7 (the 25% budget of 60 is 15), then judged not freeing; then one now and one per
    // 5 min.
    await runFor(11 * minute);
    handle.stop();
    expect(stopped.length).toBeGreaterThanOrEqual(17);
    expect(stopped.length).toBeLessThanOrEqual(19);
  });

  it("an episode ends after 10 calm minutes, and a new one has a new budget", async () => {
    add(
      Array.from({ length: 40 }, (_, i) => ({
        id: `p${i}`,
        priority: 0,
        idleMinutes: 120,
        bytes: 100 * MiB,
      })),
    );
    let pressured = true;
    const handle = controller({
      available: (freed) => (pressured ? 6.5 * GiB + freed / 3 : 30 * GiB),
    });
    await runFor(10 * minute);
    expect(stopped).toHaveLength(4);
    pressured = false;
    await runFor(11 * minute);
    pressured = true;
    await runFor(10 * minute);
    handle.stop();
    expect(stopped).toHaveLength(8);
  });
});
