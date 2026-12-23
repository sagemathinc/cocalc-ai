/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A status message that cannot be sent must not stop a fleet rollout or change
// how it ends.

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

let summary: any;
let statuses: string[];
let unhandled: unknown[];
const onUnhandled = (err: unknown) => unhandled.push(err);

beforeEach(() => {
  jest.clearAllMocks();
  statuses = [];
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
        hosts: { "host-a": {} },
      },
    },
  };
  jest.mocked(lroDb.getLro).mockImplementation(async () => summary);
  jest.mocked(lroDb.updateLro).mockImplementation(async (update) => {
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

// Until the rollout is really over: the worker looks for the next one only then.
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
