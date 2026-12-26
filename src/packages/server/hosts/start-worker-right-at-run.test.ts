/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A relocation and a change of the public route ask again whether the account
// that ordered them may do so: only as long as nothing has been changed.

import getPool from "@cocalc/database/pool";
import { migrateHostPublicRouteInternal } from "@cocalc/server/cloud/public-route";
import * as hosts from "../conat/api/hosts";
import * as lroDb from "../lro/lro-db";
import * as stream from "../lro/stream";
import { releaseRelocationLease } from "./maintenance";
import { relocateHost } from "./relocate";
import { startHostLroWorker } from "./start-worker";

jest.mock("../lro/lro-db", () => ({
  claimLroOps: jest.fn(),
  createLro: jest.fn(),
  getLro: jest.fn(),
  touchLro: jest.fn(),
  updateLro: jest.fn(),
}));
jest.mock("../conat/api/hosts", () => ({
  assertHostOpStillAllowed: jest.fn(),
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
jest.mock("@cocalc/server/cloud/public-route", () => ({
  migrateHostPublicRouteInternal: jest.fn(),
}));
jest.mock("./relocate", () => ({
  ...jest.requireActual("./relocate"),
  relocateHost: jest.fn(),
}));
jest.mock("./maintenance", () => ({
  ...jest.requireActual("./maintenance"),
  releaseRelocationLease: jest.fn(),
}));

const LEASE = "test-lease";
let summary: any;
let host: any;

function setup(kind: string, input: object) {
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

beforeEach(() => {
  jest.clearAllMocks();
  host = { id: "test-host", status: "running", metadata: {} };
  jest.mocked(lroDb.getLro).mockImplementation(async () => summary);
  jest.mocked(lroDb.touchLro).mockResolvedValue(undefined as any);
  jest.mocked(lroDb.updateLro).mockImplementation(async (update) => {
    summary = { ...summary, ...update };
    return summary;
  });
  jest.mocked(stream.publishLroSummary).mockResolvedValue(undefined as any);
  jest.mocked(stream.publishLroEvent).mockResolvedValue(undefined);
  jest.mocked(hosts.assertHostOpStillAllowed).mockResolvedValue(undefined);
  jest.mocked(relocateHost).mockResolvedValue({} as any);
  jest.mocked(migrateHostPublicRouteInternal).mockResolvedValue({} as any);
  const query = jest.fn(async (sql: string) => ({
    rows: sql.includes("FROM project_hosts") ? [host] : [],
  }));
  jest.mocked(getPool).mockReturnValue({ query } as any);
});

const refuse = () =>
  jest
    .mocked(hosts.assertHostOpStillAllowed)
    .mockRejectedValue(new Error("not authorized"));

describe("a relocation", () => {
  beforeEach(() => {
    setup("host-relocate", { lease_id: LEASE });
    host.maintenance = {
      kind: "relocation",
      state: "preparing",
      lease_id: LEASE,
    };
  });

  it("asks for the account that ordered it, then runs", async () => {
    await run();
    expect(hosts.assertHostOpStillAllowed).toHaveBeenCalledWith({
      kind: "host-relocate",
      account_id: "test-account",
      id: "test-host",
    });
    expect(relocateHost).toHaveBeenCalledTimes(1);
    expect(summary.status).toBe("succeeded");
  });

  it("is refused before anything is changed, and gives the host back", async () => {
    refuse();
    await run();
    expect(relocateHost).not.toHaveBeenCalled();
    expect(releaseRelocationLease).toHaveBeenCalledWith({
      host_id: "test-host",
      lease_id: LEASE,
    });
    expect(summary).toMatchObject({
      status: "failed",
      error: "Error: not authorized",
    });
  });

  it("isn't asked again once its maintenance window has begun", async () => {
    host.maintenance.state = "in_progress";
    refuse();
    await run();
    expect(hosts.assertHostOpStillAllowed).not.toHaveBeenCalled();
    expect(relocateHost).toHaveBeenCalledTimes(1);
  });
});

describe("a change of the public route", () => {
  beforeEach(() => setup("host-public-route", { mode: "cloudflare-proxy" }));

  it("asks for the account that ordered it, then runs", async () => {
    await run();
    expect(hosts.assertHostOpStillAllowed).toHaveBeenCalledWith({
      kind: "host-public-route",
      account_id: "test-account",
      id: "test-host",
    });
    expect(migrateHostPublicRouteInternal).toHaveBeenCalledTimes(1);
    expect(migrateHostPublicRouteInternal).toHaveBeenCalledWith(
      expect.objectContaining({ op_id: "test-op", mode: "cloudflare-proxy" }),
    );
    expect(summary.status).toBe("succeeded");
  });

  it("is refused before the route is changed", async () => {
    refuse();
    await run();
    expect(migrateHostPublicRouteInternal).not.toHaveBeenCalled();
    expect(summary).toMatchObject({
      status: "failed",
      error: "Error: not authorized",
    });
  });

  it.each([
    ["another operation", "older-op"],
    ["an unknown operation", undefined],
  ])("is asked when %s was left unfinished", async (_what, op_id) => {
    host.metadata = { public_route: { status: "preparing", op_id } };
    refuse();
    await run();
    expect(migrateHostPublicRouteInternal).not.toHaveBeenCalled();
    expect(summary.status).toBe("failed");
  });

  it("is finished when an earlier run has begun it", async () => {
    host.metadata = {
      public_route: { status: "preparing", op_id: "test-op" },
    };
    refuse();
    await run();
    expect(hosts.assertHostOpStillAllowed).not.toHaveBeenCalled();
    expect(migrateHostPublicRouteInternal).toHaveBeenCalledTimes(1);
  });
});
