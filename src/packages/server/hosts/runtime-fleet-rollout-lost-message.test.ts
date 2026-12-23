/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A status message that cannot be sent must not stop a fleet rollout or change
// how it ends. A cancel stops it, whatever happens to the messages.

import { promoteProjectHostRuntimeDeployments } from "@cocalc/database/postgres/project-host-runtime-deployments";
import { upgradeHostSoftware } from "@cocalc/server/conat/api/hosts-routed";
import * as lroDb from "../lro/lro-db";
import * as stream from "../lro/stream";
import { startHostRuntimeFleetRolloutWorker } from "./runtime-fleet-rollout-worker";

jest.mock("../lro/lro-db", () => ({
  claimLroOps: jest.fn(),
  getLro: jest.fn(),
  touchLro: jest.fn(async () => undefined),
  updateLro: jest.fn(),
}));
jest.mock("../lro/stream", () => ({
  publishLroSummary: jest.fn(),
  publishLroEvent: jest.fn(),
}));

jest.mock("@cocalc/database/pool", () => ({
  __esModule: true,
  default: jest.fn(() => ({ query: async () => ({ rows: [] }) })),
}));
jest.mock("@cocalc/database/postgres/project-host-runtime-deployments", () => ({
  promoteProjectHostRuntimeDeployments: jest.fn(),
}));
jest.mock("@cocalc/database/postgres/project-host-metrics", () => ({
  getProjectHostStoragePressureWindows: jest.fn(async () => []),
}));
jest.mock("@cocalc/database/settings/server-settings", () => ({
  getServerSettings: jest.fn(async () => ({})),
}));
jest.mock("@cocalc/server/monitoring/ux-latency", () => ({
  getUxLatencySummary: jest.fn(async () => ({})),
  getUxLatencySlaThresholdsFromSettings: jest.fn(() => ({})),
}));
jest.mock("@cocalc/server/projects/maintenance-status", () => ({
  getProjectRecoveryHealth: jest.fn(async () => ({ by_host_class: [] })),
}));
jest.mock("@cocalc/server/conat/api/system", () => ({
  getLaunchHealth: jest.fn(async () => ({
    checked_at: new Date().toISOString(),
    checks: [{ id: "project-recovery", level: "healthy" }],
  })),
  uxLatencyHealthAssessments: jest.fn(() => []),
}));
jest.mock("@cocalc/server/conat/api/hosts-routed", () => ({
  upgradeHostSoftware: jest.fn(),
  rolloutHostManagedComponents: jest.fn(),
  waitForHostLro: jest.fn(),
  getHostRuntimeDeploymentStatus: jest.fn(async ({ id }) => ({
    host_id: id,
    observed_artifacts: [
      {
        artifact: "project-host",
        current_version: "v2",
        installed_versions: ["v2"],
      },
    ],
    observed_components: [
      {
        component: "project-host",
        artifact: "project-host",
        runtime_state: "running",
        version_state: "aligned",
        running_versions: ["v2"],
        running_pids: [1],
      },
    ],
    observed_host_agent: {
      project_host: {
        rollout: {
          phase: "promoted",
          target_version: "v2",
          running_version: "v2",
          healthy: true,
        },
      },
    },
  })),
}));

let promoted: boolean;
let summary: any;
let statuses: string[];
let unhandled: unknown[];
const onUnhandled = (err: unknown) => unhandled.push(err);

beforeEach(() => {
  jest.clearAllMocks();
  statuses = [];
  promoted = false;
  // like the real one: nothing is promoted if this throws
  jest
    .mocked(promoteProjectHostRuntimeDeployments)
    .mockImplementation(async ({ inTransaction }) => {
      await inTransaction?.({ id: "client" } as any);
      promoted = true;
    });
  unhandled = [];
  process.on("unhandledRejection", onUnhandled);
  // The only host is done and checked, so only the end is left to do.
  summary = {
    op_id: "test-op",
    kind: "host-runtime-fleet-rollout",
    scope_type: "hub",
    scope_id: "hub",
    created_by: "test-account",
    status: "running",
    input: { host_ids: ["host-a"], version: "v2" },
    progress_summary: {
      hosts: [{ host_id: "host-a", status: "succeeded" }],
      recovery_stop_gate_passed_host_ids: ["host-a"],
      recovery_stop_gate_baseline: {
        checked_at: new Date().toISOString(),
        recovery_level: "healthy",
        latency_level: "healthy",
        hosts: {
          "host-a": {
            oldest_backup_delay_seconds: 0,
            emergency_seconds: null,
            latest_valid_pressure_at: null,
          },
        },
      },
    },
  };
  jest.mocked(lroDb.getLro).mockImplementation(async () => summary);
  jest.mocked(lroDb.updateLro).mockImplementation(async (update) => {
    if (update.if_status && !update.if_status.includes(summary.status)) return;
    summary = { ...summary, ...update };
    if (update.status) statuses.push(update.status);
    return summary;
  });
  jest
    .mocked(stream.publishLroSummary)
    .mockRejectedValue(new Error("message timeout"));
  jest
    .mocked(stream.publishLroEvent)
    .mockRejectedValue(new Error("message timeout"));
});

afterEach(() => {
  process.off("unhandledRejection", onUnhandled);
});

// Until the rollout is really over: only then does the worker look for the next.
async function run() {
  const next = new Promise<void>((resolve) => {
    let claimed = false;
    jest.mocked(lroDb.claimLroOps).mockImplementation(async () => {
      if (claimed) {
        resolve();
        return [];
      }
      claimed = true;
      return [summary];
    });
  });
  const stop = startHostRuntimeFleetRolloutWorker({ intervalMs: 10 });
  try {
    await next;
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    stop();
  }
}

test("a rollout succeeds when all its messages are lost", async () => {
  await run();
  expect(statuses).toEqual(["running", "succeeded"]);
  expect(summary.error).toBeNull();
  expect(unhandled).toEqual([]);
});

test("a rollout fails with its own error", async () => {
  summary.progress_summary.recovery_stop_gate_baseline.recovery_level =
    "unknown";
  await run();
  expect(statuses).toEqual(["failed"]);
  expect(summary.error).toContain("requires known project recovery health");
  expect(unhandled).toEqual([]);
});

test("the worker goes on when even the failure cannot be stored", async () => {
  jest.mocked(lroDb.updateLro).mockRejectedValue(new Error("database error"));
  await run();
  expect(lroDb.updateLro).toHaveBeenCalledWith(
    expect.objectContaining({ op_id: "test-op", status: "failed" }),
  );
  expect(unhandled).toEqual([]);
});

describe("a rollout that sets the global default", () => {
  beforeEach(() => {
    summary.input.promote_global = true;
  });

  // Stores a cancel while this message is on its way, and then loses it.
  function cancelDuring(phase: string) {
    jest
      .mocked(stream.publishLroSummary)
      .mockImplementation(async ({ summary: sent }) => {
        if ((sent.progress_summary as any)?.phase === phase) {
          await new Promise((resolve) => setImmediate(resolve));
          summary = { ...summary, status: "canceled", error: "canceled" };
        }
        throw new Error("message timeout");
      });
  }

  test("sets it and succeeds when all messages are lost", async () => {
    await run();
    expect(promoted).toBe(true);
    expect(summary.status).toBe("succeeded");
    // both in one transaction
    expect(lroDb.updateLro).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "succeeded",
        client: { id: "client" },
      }),
    );
  });

  test("does not set it after a cancel during the last message", async () => {
    cancelDuring("promoting");
    await run();
    expect(promoteProjectHostRuntimeDeployments).not.toHaveBeenCalled();
    expect(statuses).not.toContain("succeeded");
    expect(summary).toMatchObject({
      status: "canceled",
      error: "canceled",
      progress_summary: {
        phase: "canceled",
        hosts: [{ host_id: "host-a", status: "succeeded" }],
      },
    });
    expect(unhandled).toEqual([]);
  });

  test("does not set it after a cancel just before the transaction", async () => {
    const promote = jest
      .mocked(promoteProjectHostRuntimeDeployments)
      .getMockImplementation()!;
    jest
      .mocked(promoteProjectHostRuntimeDeployments)
      .mockImplementation(async (opts) => {
        summary = { ...summary, status: "canceled", error: "canceled" };
        await promote(opts);
      });
    await run();
    expect(promoteProjectHostRuntimeDeployments).toHaveBeenCalledTimes(1);
    expect(promoted).toBe(false);
    expect(summary).toMatchObject({ status: "canceled", error: "canceled" });
  });

  test("does not touch a host after a cancel during the message before it", async () => {
    summary.progress_summary.hosts = [];
    summary.progress_summary.recovery_stop_gate_passed_host_ids = [];
    cancelDuring("canary");
    await run();
    expect(upgradeHostSoftware).not.toHaveBeenCalled();
    expect(promoteProjectHostRuntimeDeployments).not.toHaveBeenCalled();
    expect(summary).toMatchObject({ status: "canceled", error: "canceled" });
  });
});
