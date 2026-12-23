/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import getPool from "@cocalc/database/pool";
import * as hosts from "../conat/api/hosts";
import * as lroDb from "../lro/lro-db";
import * as stream from "../lro/stream";
import * as wait from "../lro/wait";
import { startHostLroWorker } from "./start-worker";

jest.mock("../lro/lro-db", () => ({
  claimLroOps: jest.fn(),
  createLro: jest.fn(),
  getLro: jest.fn(),
  touchLro: jest.fn(),
  updateLro: jest.fn(),
}));
jest.mock("../lro/wait", () => ({
  waitForDurableLroCompletion: jest.fn(),
}));
jest.mock("../conat/api/hosts", () => ({
  stopHostInternal: jest.fn(),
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

test("a host stops even if the message about a backup it creates is lost", async () => {
  jest.clearAllMocks();
  let hostStatus = "running";
  let summary: any = {
    op_id: "test-op",
    kind: "host-stop",
    scope_type: "host",
    scope_id: "test-host",
    created_by: "test-account",
    status: "queued",
    input: { id: "test-host" },
  };
  const backup: any = {
    op_id: "backup-op",
    kind: "project-backup",
    scope_type: "project",
    scope_id: "test-project",
    created_by: "test-account",
    status: "queued",
  };
  let claimed = false;
  jest.mocked(lroDb.claimLroOps).mockImplementation(async ({ kind }) => {
    if (kind !== "host-stop" || claimed) return [];
    claimed = true;
    return [summary];
  });
  jest.mocked(lroDb.createLro).mockResolvedValue(backup);
  jest.mocked(lroDb.getLro).mockImplementation(async () => summary);
  jest.mocked(lroDb.touchLro).mockResolvedValue(undefined as any);
  const statuses: string[] = [];
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => {
    finish = resolve;
  });
  jest.mocked(lroDb.updateLro).mockImplementation(async (update) => {
    summary = { ...summary, ...update };
    if (update.status) statuses.push(update.status);
    // the last thing an operation does, however it ended
    if (update.status == null && update.progress_summary?.phase === "done") {
      finish();
    }
    return summary;
  });
  jest
    .mocked(wait.waitForDurableLroCompletion)
    .mockResolvedValue({ ...backup, status: "succeeded" });
  let lost = 0;
  jest
    .mocked(stream.publishLroSummary)
    .mockImplementation(async ({ summary }) => {
      if (summary.kind === "project-backup") {
        lost += 1;
        throw new Error("timeout");
      }
    });
  jest.mocked(stream.publishLroEvent).mockResolvedValue(undefined);
  jest.mocked(hosts.stopHostInternal).mockImplementation(async () => {
    hostStatus = "off";
    return {} as any;
  });
  const query = jest.fn(async (sql: string) => {
    if (sql.includes("FROM project_hosts")) {
      return {
        rows: [{ id: "test-host", status: hostStatus, metadata: {} }],
      };
    }
    if (sql.includes("FROM projects") && sql.includes("last_backup")) {
      return {
        rows: [
          {
            project_id: "test-project",
            provisioned: true,
            state: { state: "opened" },
            last_edited: new Date(),
            last_backup: null,
          },
        ],
      };
    }
    return { rows: [] };
  });
  jest.mocked(getPool).mockReturnValue({ query } as any);

  const stop = startHostLroWorker({ maxParallel: 1, intervalMs: 1_000_000 });
  try {
    await finished;
    await new Promise((resolve) => setImmediate(resolve));
    expect(lost).toBe(1);
    expect(wait.waitForDurableLroCompletion).toHaveBeenCalledTimes(1);
    expect(hosts.stopHostInternal).toHaveBeenCalledTimes(1);
    expect(statuses).toEqual(["running", "succeeded"]);
    expect(summary.error).toBeNull();
  } finally {
    stop();
  }
});
