/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A host is removed as the account that ordered it, which is checked there
// again (see deleteHostInternal).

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
  deleteHostInternal: jest.fn(),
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

let summary: any;
let host: any;
let projects: any[];

function setup(kind: string, created_by: string, input: object = {}) {
  summary = {
    op_id: "test-op",
    kind,
    scope_type: "host",
    scope_id: "test-host",
    created_by,
    status: "queued",
    input: { id: "test-host", account_id: created_by, ...input },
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

beforeEach(() => {
  jest.clearAllMocks();
  host = { id: "test-host", status: "running", metadata: {} };
  projects = [];
  jest.mocked(lroDb.getLro).mockImplementation(async () => summary);
  jest.mocked(lroDb.touchLro).mockResolvedValue(undefined as any);
  jest.mocked(lroDb.updateLro).mockImplementation(async (update) => {
    summary = { ...summary, ...update };
    return summary;
  });
  jest.mocked(stream.publishLroSummary).mockResolvedValue(undefined as any);
  jest.mocked(stream.publishLroEvent).mockResolvedValue(undefined);
  jest.mocked(hosts.deleteHostInternal).mockImplementation(async () => {
    host.status = "deprovisioned";
  });
  const query = jest.fn(async (sql: string) => ({
    rows: sql.includes("FROM project_hosts")
      ? [host]
      : sql.includes("last_backup")
        ? projects
        : [],
  }));
  jest.mocked(getPool).mockReturnValue({ query } as any);
});

test.each<[string, string, string, object, boolean]>([
  ["an administrator", "host-deprovision", "admin-account", {}, false],
  ["an administrator", "host-delete", "admin-account", {}, false],
  [
    "the billing of an unpaid host",
    "host-deprovision",
    "owner-account",
    { skip_backups: true, billing_enforcement: true },
    true,
  ],
  [
    "someone, not the billing",
    "host-deprovision",
    "owner-account",
    { billing_enforcement: false },
    false,
  ],
  // The billing only deprovisions; it never deletes the host's record.
  [
    "the billing",
    "host-delete",
    "owner-account",
    { billing_enforcement: true },
    false,
  ],
])(
  "an order of %s (%s) runs as %s",
  async (_who, kind, account_id, input, ignore_deletion_protection) => {
    setup(kind, account_id, input);
    await run();
    expect(jest.mocked(hosts.deleteHostInternal).mock.calls).toEqual([
      [
        {
          account_id,
          id: "test-host",
          // only host-delete may delete the host's record
          keep_record: kind === "host-deprovision",
          // only the billing may deprovision a host with deletion protection
          ignore_deletion_protection,
        },
      ],
    ]);
    expect(summary).toMatchObject({ status: "succeeded", error: null });
  },
);

test("an order that is refused when it runs fails with the reason", async () => {
  setup("host-deprovision", "former-admin-account");
  jest
    .mocked(hosts.deleteHostInternal)
    .mockRejectedValue(new Error("not authorized"));
  await run();
  expect(summary).toMatchObject({
    status: "failed",
    error: "Error: not authorized",
  });
  expect(host.status).toBe("running");
});

test.each(["deprovisioning", "deprovisioned"])(
  "a deprovision succeeds without backups when the host is %s already",
  async (status) => {
    setup("host-deprovision", "owner-account");
    host.status = status;
    projects = [
      {
        project_id: "test-project",
        provisioned: true,
        state: { state: "opened" },
        last_edited: new Date(),
        last_backup: null,
      },
    ];
    await run();
    expect(lroDb.createLro).not.toHaveBeenCalled();
    expect(summary).toMatchObject({ status: "succeeded", error: null });
  },
);

test("the host is asked for its deletion protection after the backups", async () => {
  setup("host-deprovision", "owner-account");
  projects = [
    {
      project_id: "test-project",
      provisioned: true,
      state: { state: "opened" },
      last_edited: new Date(),
      last_backup: null,
    },
  ];
  const backup: any = {
    op_id: "backup-op",
    kind: "project-backup",
    scope_type: "project",
    scope_id: "test-project",
    status: "queued",
  };
  jest.mocked(lroDb.createLro).mockResolvedValue(backup);
  jest.mocked(wait.waitForDurableLroCompletion).mockImplementation(async () => {
    host.deletion_protection = true;
    return { ...backup, status: "succeeded" };
  });
  // as deleteHostInternal, which reads the host itself
  jest
    .mocked(hosts.deleteHostInternal)
    .mockImplementation(async ({ ignore_deletion_protection }) => {
      if (host.deletion_protection && !ignore_deletion_protection) {
        throw new Error("deletion protection is enabled for this host");
      }
      host.status = "deprovisioned";
    });
  await run();
  expect(wait.waitForDurableLroCompletion).toHaveBeenCalledTimes(1);
  expect(summary).toMatchObject({
    status: "failed",
    error: "Error: deletion protection is enabled for this host",
  });
  expect(host.status).toBe("running");
});
