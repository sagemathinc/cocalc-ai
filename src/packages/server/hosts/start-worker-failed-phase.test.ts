/*
 * This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 * License: MS-RSL - see LICENSE.md for details
 */

import { failedDuringProgress, startHostLroWorker } from "./start-worker";
import * as lroDb from "../lro/lro-db";
import * as hosts from "../conat/api/hosts";
import getPool from "@cocalc/database/pool";
import * as stream from "../lro/stream";

jest.mock("../lro/lro-db", () => ({
  claimLroOps: jest.fn(),
  createLro: jest.fn(),
  getLro: jest.fn(),
  touchLro: jest.fn(),
  updateLro: jest.fn(),
}));
jest.mock("../conat/api/hosts", () => ({
  upgradeHostSoftwareInternal: jest.fn(),
  isProjectHostLocalRollbackError: jest.fn(() => false),
  hostSoftwareLifecycleOpRefusal: jest.fn(async () => undefined),
}));
jest.mock("../lro/stream", () => ({
  publishLroSummary: jest.fn(),
  publishLroEvent: jest.fn(),
}));
jest.mock("@cocalc/database/pool", () => ({
  __esModule: true,
  default: jest.fn(),
}));

describe("failedDuringProgress", () => {
  test("is undefined before any progress", () => {
    expect(failedDuringProgress(undefined)).toBeUndefined();
  });

  test("keeps the phase, message and rollout fields, not other detail", () => {
    expect(
      failedDuringProgress({
        step: "waiting",
        message: "Downloading/installing artifact",
        detail: {
          host_id: "h",
          targets: [{ artifact: "tools" }],
          rollout_phase: "artifact.installing",
          rollout_phase_owner: "artifact installation",
          phase_timings_ms: { host_control_upgrade_ms: 600_000 },
        },
      }),
    ).toEqual({
      phase: "waiting",
      message: "Downloading/installing artifact",
      rollout_phase: "artifact.installing",
      rollout_phase_owner: "artifact installation",
      phase_timings_ms: { host_control_upgrade_ms: 600_000 },
    });
  });
});

describe("a failed host upgrade op", () => {
  test("keeps the rollout phase it was in when it failed", async () => {
    jest.clearAllMocks();
    let summary: any = {
      op_id: "test-op",
      kind: "host-upgrade-software",
      scope_type: "host",
      scope_id: "test-host",
      created_by: "test-account",
      status: "queued",
      input: { id: "test-host", targets: [{ artifact: "tools" }] },
    };
    let claimed = false;
    jest.mocked(lroDb.claimLroOps).mockImplementation(async (opts) => {
      if (opts.kind !== "host-upgrade-software" || claimed) return [];
      claimed = true;
      return [summary];
    });
    jest.mocked(lroDb.getLro).mockImplementation(async () => summary);
    jest.mocked(lroDb.touchLro).mockResolvedValue(undefined as any);
    jest.mocked(stream.publishLroSummary).mockResolvedValue(undefined as any);
    jest.mocked(stream.publishLroEvent).mockResolvedValue(undefined as any);
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const failedSnapshots: any[] = [];
    jest.mocked(lroDb.updateLro).mockImplementation(async (update) => {
      summary = { ...summary, ...update };
      if (update.status === "failed") {
        failedSnapshots.push(structuredClone(summary));
      }
      if (
        update.progress_summary?.phase === "done" &&
        summary.status === "failed"
      ) {
        finish();
      }
      return summary;
    });
    // the events a tools upgrade really reports, then a slow failing call
    jest
      .mocked(hosts.upgradeHostSoftwareInternal)
      .mockImplementation(async (opts: any) => {
        await opts.onProgress?.({
          rollout_phase: "host_control.preflight",
          rollout_phase_label: "Checking project-host control service",
          rollout_phase_owner: "host-control preflight",
        });
        await opts.onProgress?.({
          rollout_phase: "host_control.ready",
          rollout_phase_label: "Project-host control service reachable",
          rollout_phase_owner: "host-control preflight",
          rollout_elapsed_ms: 3,
        });
        await opts.onProgress?.({
          rollout_phase: "artifact.host_upgrade_call",
          rollout_phase_label: "Host downloading and installing artifacts",
          rollout_phase_owner: "artifact installation",
        });
        await new Promise((resolve) => setTimeout(resolve, 30));
        // a repeated report of the same phase keeps the phase's start time
        await opts.onProgress?.({
          rollout_phase: "artifact.host_upgrade_call",
          rollout_phase_label: "Host downloading and installing artifacts",
          rollout_phase_owner: "artifact installation",
          rollout_elapsed_ms: 30,
        });
        await new Promise((resolve) => setTimeout(resolve, 30));
        throw new Error("timeout - upgradeSoftware did not return");
      });
    const query = jest.fn(async (sql: string) => {
      if (sql.includes("FROM project_hosts")) {
        return {
          rows: [{ id: "test-host", status: "running", metadata: {} }],
        };
      }
      return { rows: [] };
    });
    jest.mocked(getPool).mockReturnValue({ query } as any);
    const stop = startHostLroWorker({ maxParallel: 1, intervalMs: 1_000_000 });
    try {
      await finished;
      await new Promise((resolve) => setImmediate(resolve));
      expect(summary.status).toBe("failed");
      expect(summary.error).toContain("upgradeSoftware did not return");
      const expected = {
        phase: "done",
        message: "operation failed",
        failed_during: {
          phase: "waiting",
          message: "Host downloading and installing artifacts",
          rollout_phase: "artifact.host_upgrade_call",
          rollout_phase_owner: "artifact installation",
        },
      };
      expect(summary.progress_summary).toMatchObject(expected);
      // the FIRST failed snapshot already says where it failed
      expect(failedSnapshots[0].progress_summary).toMatchObject(expected);
      expect(
        failedSnapshots[0].progress_summary.failed_during.step_elapsed_ms,
      ).toBeGreaterThanOrEqual(55);
    } finally {
      stop();
    }
  });
});
