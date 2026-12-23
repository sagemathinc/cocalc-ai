/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A status message that cannot be sent must not change how a host operation
// ends: the database has the result, the message only tells who is watching.

import getPool from "@cocalc/database/pool";
import * as hosts from "../conat/api/hosts";
import * as lroDb from "../lro/lro-db";
import * as stream from "../lro/stream";
import * as wait from "../lro/wait";
import { stopSelfHostReverseTunnel } from "@cocalc/server/self-host/ssh-target";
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
  upgradeHostSoftwareInternal: jest.fn(),
  rollbackProjectHostOverSshInternal: jest.fn(),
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

jest.mock("@cocalc/server/self-host/ssh-target", () => ({
  ...jest.requireActual("@cocalc/server/self-host/ssh-target"),
  stopSelfHostReverseTunnel: jest.fn(),
}));
jest.mock("./runtime-transition", () => ({
  beginPlannedProjectHostRuntimeTransition: jest.fn(async () => undefined),
  endPlannedProjectHostRuntimeTransition: jest.fn(async () => undefined),
}));
jest.mock("awaiting", () => ({
  ...jest.requireActual("awaiting"),
  delay: jest.fn(async () => undefined),
}));

const BACKUP: any = {
  op_id: "backup-op",
  kind: "project-backup",
  scope_type: "project",
  scope_id: "test-project",
  created_by: "test-account",
  status: "queued",
};

let summary: any;
let statuses: string[];
let sent: any[];
let host: any;
let onLoadHost: () => void;
let unhandled: unknown[];
const onUnhandled = (err: unknown) => unhandled.push(err);

function setup(kind: string, input: object = {}) {
  summary = {
    op_id: "test-op",
    kind,
    scope_type: "host",
    scope_id: "test-host",
    created_by: "test-account",
    status: "queued",
    input: { id: "test-host", ...input },
  };
}

// Runs the operation in the worker, until it is really over: the worker
// starts the next one only then.
async function run() {
  const next = new Promise<void>((resolve) => {
    let claimed = false;
    jest.mocked(lroDb.claimLroOps).mockImplementation(async (opts) => {
      if (opts.kind !== summary.kind) return [];
      if (claimed) {
        resolve();
        return [];
      }
      claimed = true;
      return [summary];
    });
  });
  const stop = startHostLroWorker({ maxParallel: 1, intervalMs: 10 });
  try {
    await next;
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    stop();
  }
}

function loseMessages(isLost: (summary: any) => boolean) {
  jest
    .mocked(stream.publishLroSummary)
    .mockImplementation(async ({ summary }) => {
      sent.push(summary);
      if (isLost(summary)) throw new Error("message timeout");
    });
}

beforeEach(() => {
  jest.clearAllMocks();
  statuses = [];
  sent = [];
  unhandled = [];
  onLoadHost = () => {};
  host = { id: "test-host", status: "running", metadata: {} };
  process.on("unhandledRejection", onUnhandled);
  jest.mocked(lroDb.createLro).mockResolvedValue(BACKUP);
  jest.mocked(lroDb.getLro).mockImplementation(async () => summary);
  jest.mocked(lroDb.touchLro).mockResolvedValue(undefined as any);
  jest.mocked(lroDb.updateLro).mockImplementation(async (update) => {
    summary = { ...summary, ...update };
    if (update.status) statuses.push(update.status);
    return summary;
  });
  jest
    .mocked(wait.waitForDurableLroCompletion)
    .mockResolvedValue({ ...BACKUP, status: "succeeded" });
  jest.mocked(stream.publishLroEvent).mockResolvedValue(undefined);
  jest.mocked(hosts.stopHostInternal).mockImplementation(async () => {
    host.status = "off";
    return {} as any;
  });
  const query = jest.fn(async (sql: string) => {
    if (sql.includes("FROM project_hosts")) {
      onLoadHost();
      return { rows: [host] };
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
});

afterEach(() => {
  process.off("unhandledRejection", onUnhandled);
  jest.restoreAllMocks();
});

describe("stopping a host", () => {
  beforeEach(() => setup("host-stop"));

  test.each<[string, (summary: any) => boolean]>([
    ["of the backup it creates", ({ kind }) => kind === "project-backup"],
    [
      "that it is running",
      ({ kind, status }) => kind === "host-stop" && status === "running",
    ],
    [
      "of its success",
      ({ kind, status }) => kind === "host-stop" && status === "succeeded",
    ],
    ["of any kind", () => true],
  ])("succeeds when the message %s is lost", async (_, isLost) => {
    loseMessages(isLost);
    await run();
    expect(sent.filter(isLost).length).toBeGreaterThan(0);
    expect(wait.waitForDurableLroCompletion).toHaveBeenCalledTimes(1);
    expect(hosts.stopHostInternal).toHaveBeenCalledTimes(1);
    expect(statuses).toEqual(["running", "succeeded"]);
    expect(summary.error).toBeNull();
    // what follows the success still happens
    expect(stopSelfHostReverseTunnel).toHaveBeenCalledWith("test-host");
    expect(summary.progress_summary).toMatchObject({ phase: "done" });
    expect(unhandled).toEqual([]);
  });

  test("does not wait for the message of the backup it creates", async () => {
    jest
      .mocked(stream.publishLroSummary)
      .mockImplementation(({ summary }) =>
        summary.kind === "project-backup"
          ? new Promise<void>(() => {})
          : Promise.resolve(),
      );
    await run();
    expect(statuses).toEqual(["running", "succeeded"]);
  });

  test("fails with its own error, whatever happens to the messages", async () => {
    loseMessages(() => true);
    jest
      .mocked(hosts.stopHostInternal)
      .mockRejectedValue(new Error("provider refused"));
    await run();
    expect(statuses).toEqual(["running", "failed"]);
    expect(summary.error).toContain("provider refused");
    expect(stopSelfHostReverseTunnel).not.toHaveBeenCalled();
    expect(unhandled).toEqual([]);
  });

  test("the worker goes on when even the failure cannot be stored", async () => {
    loseMessages(() => false);
    jest.mocked(lroDb.updateLro).mockRejectedValue(new Error("database error"));
    await run();
    expect(lroDb.updateLro).toHaveBeenCalledWith(
      expect.objectContaining({ op_id: "test-op", status: "failed" }),
    );
    expect(unhandled).toEqual([]);
  });
});

describe("a host upgrade that was rolled back", () => {
  beforeEach(() => {
    setup("host-upgrade-software", {
      targets: [{ artifact: "project-host", version: "v2" }],
    });
    host.metadata = {
      host_agent: { project_host: { last_known_good_version: "v1" } },
      software: { project_host: "neither" },
    };
    jest
      .mocked(hosts.upgradeHostSoftwareInternal)
      .mockRejectedValue(new Error("upgrade broke"));
    loseMessages(({ status }) => status === "failed");
  });

  test("over ssh keeps its error and result when the message is lost", async () => {
    // Waiting for the new version ends at its time limit; the host is seen
    // again after the rollback.
    let offset = 0;
    const now = Date.now;
    jest.spyOn(Date, "now").mockImplementation(() => now() + offset);
    onLoadHost = () => {
      offset += 61_000;
      host.last_seen = new Date(now() + offset + 61_000);
    };
    const rollback: any = { host_id: "test-host", version: "v1" };
    jest
      .mocked(hosts.rollbackProjectHostOverSshInternal)
      .mockResolvedValue(rollback);
    await run();
    expect(hosts.rollbackProjectHostOverSshInternal).toHaveBeenCalledTimes(1);
    expect(statuses).toEqual(["running", "failed"]);
    expect(summary.error).toBe(
      "project-host upgrade failed and was automatically rolled back: upgrade broke",
    );
    expect(summary.result.automatic_rollback).toEqual(rollback);
  });

  test("by the host itself keeps its error and result when the message is lost", async () => {
    const automaticRollback = { rolled_back_to: "v1" };
    jest
      .mocked(hosts.isProjectHostLocalRollbackError)
      .mockReturnValueOnce(true);
    jest
      .mocked(hosts.upgradeHostSoftwareInternal)
      .mockRejectedValue(
        Object.assign(new Error("upgrade broke"), { automaticRollback }),
      );
    await run();
    expect(statuses).toEqual(["running", "failed"]);
    expect(summary.error).toBe(
      "project-host upgrade failed and was automatically rolled back locally: upgrade broke",
    );
    expect(summary.result.automatic_rollback).toEqual(automaticRollback);
  });
});
