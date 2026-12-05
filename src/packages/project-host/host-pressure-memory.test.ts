/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import type { HostCurrentMetrics } from "@cocalc/conat/hub/api/hosts";
import { startHostPressureController } from "./host-pressure";
import { listProjectsByStates } from "./sqlite/projects";
import {
  getProjectStopState,
  listProjectStopPolicies,
  upsertProjectStopState,
} from "./sqlite/stop-policy";

// These tests exercise a shared-pool host (the bay's known policy: enforce).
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

const now = Date.parse("2026-09-27T12:00:00Z");
const minute = 60_000;

describe("memory pressure eviction", () => {
  beforeEach(() => {
    jest.useFakeTimers({ now });
    jest.clearAllMocks();
    jest.mocked(getProjectStopState).mockReturnValue(undefined);
  });

  afterEach(() => jest.useRealTimers());

  function projects(rows: [string, number, number | null][]) {
    jest
      .mocked(listProjectsByStates)
      .mockReturnValue(
        rows.map(([project_id]) => ({ project_id, state: "running" })),
      );
    jest.mocked(listProjectStopPolicies).mockReturnValue(
      rows
        .filter(([project_id]) => project_id !== "missing-policy")
        .map(([project_id, shared_compute_priority, idleMinutes]) => ({
          project_id,
          owner_account_id: "owner",
          shared_compute_priority,
          authoritative_last_edited_ms:
            idleMinutes == null ? null : now - idleMinutes * minute,
          policy_updated_ms: now,
          stop_override: "default",
        })),
    );
  }

  async function run(
    metrics: HostCurrentMetrics,
    readPressurePolicy?: Parameters<
      typeof startHostPressureController
    >[0]["readPressurePolicy"],
  ) {
    const stopProject = jest.fn(async (_opts: { project_id: string }) => {});
    const reportPressureAction = jest.fn(async () => {});
    const controller = startHostPressureController({
      refreshMetrics: async () => metrics,
      getCurrentMetrics: () => metrics,
      stopProject,
      // At controller start, without cgroup memory readings (the old
      // count limits apply).
      restartGraceMs: 0,
      readProjectMemory: async () => ({ ok: false, bytes: new Map() }),
      readMemoryStall: async () => undefined,
      reportPressureAction,
      ...(readPressurePolicy ? { readPressurePolicy } : {}),
    });
    try {
      await jest.advanceTimersByTimeAsync(0);
      return {
        stopProject,
        reportPressureAction,
        state: controller.getCurrentState(),
      };
    } finally {
      controller.stop();
    }
  }

  it("protects recent and unknown activity, with an inclusive idle boundary", async () => {
    projects([
      ["active-free", 0, 1],
      ["just-too-recent", 0, 59.99],
      ["boundary", 0, 60],
      // A paying project needs 6 h idle under ordinary pressure.
      ["recent-paid", 5, 359],
      ["idle-paid", 5, 360],
      ["missing-policy", 0, null],
      ["missing-edit", 0, null],
      ["future-edit", 0, -1],
      ["zero-edit", 0, now / minute],
      ["invalid-edit", 0, NaN],
      ["infinite-edit", 0, Infinity],
    ]);
    const { stopProject, reportPressureAction, state } = await run({
      memory_used_percent: 81,
    });
    // Free projects go before paying ones (tier first, then idle).
    expect(stopProject.mock.calls.map(([opts]) => opts.project_id)).toEqual([
      "boundary",
      "idle-paid",
    ]);
    expect(state).toMatchObject({ zone: "pressure", candidate_count: 2 });
    expect(reportPressureAction).toHaveBeenCalledWith(
      expect.objectContaining({
        project_id: "idle-paid",
        reason: expect.stringContaining("idle_ms:21600000"),
      }),
    );
  });

  it("does not stop active projects when no idle candidates remain", async () => {
    projects([
      ["active-free", 0, 1],
      ["active-paid", 5, 2],
    ]);
    const { stopProject, state } = await run({ memory_used_percent: 81 });
    expect(stopProject).not.toHaveBeenCalled();
    expect(state).toMatchObject({
      zone: "pressure",
      candidate_count: 0,
      last_action_status: "no_candidates",
    });
  });

  it.each([
    { memory_used_percent: 91 },
    {
      memory_total_bytes: 8 * 1024 ** 3,
      memory_available_bytes: 0.5 * 1024 ** 3,
    },
  ])(
    "keeps recently active projects evictable in a memory emergency: %j",
    async (metrics) => {
      projects([
        ["active-free", 0, 1],
        ["idle-paid", 5, 60],
      ]);
      jest.mocked(getProjectStopState).mockImplementation((project_id) =>
        project_id === "active-free"
          ? {
              project_id,
              last_started_ms: now - minute,
              pressure_cooldown_until_ms: now + minute,
            }
          : undefined,
      );
      const { stopProject, state } = await run(metrics);
      // Free first, even when recently active.
      expect(stopProject.mock.calls.map(([opts]) => opts.project_id)).toEqual([
        "active-free",
        "idle-paid",
      ]);
      expect(state).toMatchObject({ zone: "emergency", candidate_count: 2 });
    },
  );

  it("keeps unknown activity as emergency fallback without inventing priority zero", async () => {
    projects([
      ["missing-policy", 0, null],
      ["missing-edit", 5, null],
      ["idle-paid", 5, 120],
      ["active-free", 0, 1],
    ]);
    const { stopProject } = await run({ memory_used_percent: 91 });
    // Free first; within a tier known activity before unknown; an unknown
    // tier last.
    expect(stopProject.mock.calls.map(([opts]) => opts.project_id)).toEqual([
      "active-free",
      "idle-paid",
      "missing-edit",
      "missing-policy",
    ]);
    expect(stopProject).toHaveBeenCalledWith(
      expect.objectContaining({
        project_id: "missing-policy",
        shared_compute_priority: undefined,
        reason: expect.stringContaining("priority:unknown"),
      }),
    );
  });

  it("does not infer tier or inactivity from absent browser presence", async () => {
    projects([
      ["older-paid", 5, 420],
      ["newer-free", 0, 90],
      ["active-paid", 5, 30],
    ]);
    jest
      .mocked(getProjectStopState)
      .mockImplementation((project_id) =>
        project_id === "newer-free"
          ? { project_id, last_browser_activity_ms: now }
          : undefined,
      );
    const { stopProject } = await run({ memory_used_percent: 81 });
    expect(stopProject.mock.calls.map(([opts]) => opts.project_id)).toEqual([
      "newer-free",
      "older-paid",
    ]);
    expect(stopProject).toHaveBeenCalledWith(
      expect.objectContaining({
        project_id: "older-paid",
        shared_compute_priority: 5,
        reason: expect.stringContaining("browser_presence_age_ms:unknown"),
      }),
    );
  });

  it("treats an unknown tier as the highest, never as free", async () => {
    projects([
      ["unknown-tier", NaN, 420],
      ["paid", 5, 420],
      ["newer-free", 0, 90],
    ]);
    const { stopProject } = await run({ memory_used_percent: 81 });
    expect(stopProject.mock.calls.map(([opts]) => opts.project_id)).toEqual([
      "newer-free",
      "paid",
      "unknown-tier",
    ]);
    expect(stopProject).toHaveBeenCalledWith(
      expect.objectContaining({
        project_id: "unknown-tier",
        shared_compute_priority: undefined,
        reason: expect.stringContaining("priority:unknown"),
      }),
    );
  });
});

describe("watch-only pressure policy", () => {
  beforeEach(() => {
    jest.useFakeTimers({ now });
    jest.clearAllMocks();
    jest.mocked(getProjectStopState).mockReturnValue(undefined);
    jest
      .mocked(listProjectsByStates)
      .mockReturnValue([{ project_id: "idle", state: "running" }] as any);
    jest.mocked(listProjectStopPolicies).mockReturnValue([
      {
        project_id: "idle",
        owner_account_id: "owner",
        shared_compute_priority: 0,
        authoritative_last_edited_ms: now - 600 * minute,
        policy_updated_ms: now,
        stop_override: "default",
      },
    ] as any);
  });

  afterEach(() => jest.useRealTimers());

  async function run(metrics: HostCurrentMetrics, policy: any) {
    const stopProject = jest.fn(async (_opts: { project_id: string }) => {});
    const controller = startHostPressureController({
      refreshMetrics: async () => metrics,
      getCurrentMetrics: () => metrics,
      stopProject,
      // At controller start, without cgroup memory readings (the old
      // count limits apply).
      restartGraceMs: 0,
      readProjectMemory: async () => ({ ok: false, bytes: new Map() }),
      readMemoryStall: async () => undefined,
      readPressurePolicy: () => policy,
    });
    try {
      await jest.advanceTimersByTimeAsync(0);
      return { stopProject, state: controller.getCurrentState() };
    } finally {
      controller.stop();
    }
  }

  const PRIVATE = {
    watchOnly: true,
    tokens: ["watch_only_private_host"],
    refreshFailures: 0,
  };
  const UNKNOWN = {
    watchOnly: true,
    tokens: ["policy_unknown"],
    refreshFailures: 0,
  };
  const STALE_SHARED = {
    watchOnly: false,
    tokens: ["policy_stale"],
    refreshFailures: 5,
  };
  const STALE_PRIVATE = {
    watchOnly: true,
    tokens: ["watch_only_private_host", "policy_stale"],
    refreshFailures: 5,
  };
  // Every comma-separated token of a published reason.
  const tokensOf = (reason?: string) => `${reason ?? ""}`.split(",");

  it.each([
    ["pressure", { memory_used_percent: 81 }],
    ["memory emergency", { memory_used_percent: 95 }],
  ])(
    "a private host never stops a project (%s), but still publishes the zone",
    async (_label, metrics) => {
      const { stopProject, state } = await run(metrics, PRIVATE);
      expect(stopProject).not.toHaveBeenCalled();
      expect(upsertProjectStopState).not.toHaveBeenCalled();
      expect(state?.zone).toMatch(/^(pressure|emergency)$/);
      expect(state?.candidate_count).toBe(0);
      expect(tokensOf(state?.reason)).toContain("watch_only_private_host");
    },
  );

  it("a stale private policy stays watch-only", async () => {
    const { stopProject, state } = await run(
      { memory_used_percent: 95 },
      STALE_PRIVATE,
    );
    expect(stopProject).not.toHaveBeenCalled();
    expect(tokensOf(state?.reason)).toEqual(
      expect.arrayContaining(["watch_only_private_host", "policy_stale"]),
    );
    expect(state?.policy_refresh_failures).toBe(5);
  });

  it("a host the bay has not answered for yet observes without stopping", async () => {
    const { stopProject, state } = await run(
      { memory_used_percent: 95 },
      UNKNOWN,
    );
    expect(stopProject).not.toHaveBeenCalled();
    expect(tokensOf(state?.reason)).toContain("policy_unknown");
  });

  it("a shared host with a stale policy still stops as before", async () => {
    const { stopProject, state } = await run(
      { memory_used_percent: 81 },
      STALE_SHARED,
    );
    expect(stopProject.mock.calls.map(([o]) => o.project_id)).toEqual(["idle"]);
    expect(tokensOf(state?.reason)).toContain("policy_stale");
  });

  it("a private host in the normal zone publishes its policy too", async () => {
    const { state } = await run({ memory_used_percent: 10 }, PRIVATE);
    expect(state?.zone).toBe("normal");
    expect(tokensOf(state?.reason)).toContain("watch_only_private_host");
    // no failed refreshes: the counter is not published
    expect(state).not.toHaveProperty("policy_refresh_failures");
  });

  it("the policy reason tokens fit the published reason token format", () => {
    for (const token of [
      "watch_only_private_host",
      "policy_unknown",
      "policy_stale",
    ]) {
      expect(token).toMatch(/^[a-z][a-z0-9_]{0,63}$/);
    }
  });
});
