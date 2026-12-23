/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Writers of the runtime deployments must not deadlock. This needs concurrent
// transactions, hence a real PostgreSQL (PGlite has a single connection); the
// suite skips itself when the server binaries are missing.

import {
  postgresBinDir,
  startRealPostgres,
  waitForLockWaiters,
  type RealPostgres,
} from "@cocalc/server/test/real-postgres";
import { uuid } from "@cocalc/util/misc";

const describeRealPostgres = postgresBinDir() ? describe : describe.skip;

describeRealPostgres("runtime deployments: concurrent writers", () => {
  let pg: RealPostgres;
  let getPool: any;
  let db: typeof import("@cocalc/database/postgres/project-host-runtime-deployments");
  const host_id = uuid();

  beforeAll(async () => {
    pg = startRealPostgres("runtime_deployments_concurrency_test");
    getPool = (await import("@cocalc/database/pool")).default;
    await getPool().query("CREATE TABLE project_hosts (id UUID PRIMARY KEY)");
    await getPool().query("INSERT INTO project_hosts VALUES ($1)", [host_id]);
    db =
      await import("@cocalc/database/postgres/project-host-runtime-deployments");
    await db.ensureProjectHostRuntimeDeploymentsSchema();
  }, 60_000);

  afterAll(async () => {
    try {
      await getPool?.().end();
    } finally {
      pg?.stop();
    }
  });

  beforeEach(async () => {
    await getPool().query("DELETE FROM project_host_runtime_deployments");
  });

  const deployments = (version: string, targets: string[]) =>
    targets.map((target) => ({
      target_type: "component" as const,
      target: target as "acp-worker",
      desired_version: version,
    }));

  const set = (
    scope_type: "global" | "host",
    version: string,
    targets: string[],
    replace = false,
  ) =>
    db.setProjectHostRuntimeDeployments({
      scope_type,
      host_id: scope_type === "host" ? host_id : undefined,
      deployments: deployments(version, targets),
      requested_by: "test",
      replace,
    });

  const promote = (version: string, targets: string[], host_ids: string[]) =>
    db.promoteProjectHostRuntimeDeployments({
      host_ids,
      deployments: deployments(version, targets),
      requested_by: "test",
    });

  const versions = async (scope_type: "global" | "host") =>
    (
      await db.listProjectHostRuntimeDeployments({
        scope_type,
        host_id: scope_type === "host" ? host_id : undefined,
      })
    ).map(({ target, desired_version }) => `${target}=${desired_version}`);

  // Holds all rows of the scope until each writer waits for a lock, so that
  // every writer has begun before any of them can finish.
  async function together(
    scope_type: "global" | "host",
    writers: (() => Promise<unknown>)[],
  ) {
    const gate = await getPool().connect();
    const running: Promise<unknown>[] = [];
    try {
      await gate.query("BEGIN");
      await gate.query(
        "SELECT 1 FROM project_host_runtime_deployments WHERE scope_type=$1 FOR UPDATE",
        [scope_type],
      );
      for (const writer of writers) {
        running.push(writer());
        running[running.length - 1].catch(() => {});
        // not on the gate: a transaction sees pg_stat_activity as it first was
        await waitForLockWaiters((sql) => getPool().query(sql), running.length);
      }
    } finally {
      await gate.query("COMMIT");
      gate.release();
    }
    await Promise.all(running);
  }

  it("a promotion and a write of the same defaults in another order", async () => {
    await set("global", "v1", ["acp-worker", "conat-router"]);
    await together("global", [
      () => promote("v2", ["acp-worker", "conat-router"], []),
      () => set("global", "v3", ["conat-router", "acp-worker"]),
    ]);
    expect(await versions("global")).toEqual([
      "acp-worker=v3",
      "conat-router=v3",
    ]);
  });

  it("a replacement by a target that another writer adds", async () => {
    await set("global", "v1", ["conat-router"]);
    await together("global", [
      () => set("global", "v2", ["acp-worker"], true),
      () => set("global", "v3", ["acp-worker", "conat-router"]),
    ]);
    expect(await versions("global")).toEqual([
      "acp-worker=v3",
      "conat-router=v3",
    ]);
  });

  it.each([
    [
      "promotion",
      () => promote("v2", ["acp-worker", "conat-router"], [host_id]),
    ],
    [
      "clearing",
      () =>
        db.clearProjectHostRuntimeDeployments({ scope_type: "host", host_id }),
    ],
  ])("a %s that removes what is written for a host", async (_, remove) => {
    await set("host", "v1", ["acp-worker", "conat-router"]);
    await together("host", [
      remove,
      () => set("host", "v3", ["conat-router", "acp-worker"]),
    ]);
    expect(await versions("host")).toEqual([
      "acp-worker=v3",
      "conat-router=v3",
    ]);
  });
});
