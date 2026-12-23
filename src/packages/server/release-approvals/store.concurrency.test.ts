/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A release approval is consumed by one conditional UPDATE, so of many
// concurrent consumes on separate connections exactly one succeeds and exactly
// one "consumed" audit event is written. This needs concurrent transactions,
// hence a real PostgreSQL (PGlite has a single connection); it skips itself
// when the server binaries are not installed.

import { randomUUID } from "node:crypto";
import {
  postgresBinDir,
  startRealPostgres,
  type RealPostgres,
} from "@cocalc/server/test/real-postgres";

jest.mock("@cocalc/server/bay-config", () => ({
  getConfiguredBayId: () => "seed",
}));
jest.mock("@cocalc/server/cluster-config", () => ({
  getConfiguredClusterSeedBayId: () => "seed",
}));

const describeRealPostgres = postgresBinDir() ? describe : describe.skip;

describeRealPostgres("release approval consume concurrency", () => {
  let pg: RealPostgres;
  let getPool: any;
  let store: typeof import("./store");

  beforeAll(async () => {
    pg = startRealPostgres("release_approvals_concurrency_test");
    getPool = (await import("@cocalc/database/pool")).default;
    const { SCHEMA } = await import("@cocalc/util/db-schema");
    const { syncSchema } =
      await import("@cocalc/database/postgres/schema/sync");
    await syncSchema({
      release_approvals: SCHEMA.release_approvals,
      release_approval_events: SCHEMA.release_approval_events,
    });
    store = await import("./store");
  }, 120_000);

  afterAll(async () => {
    try {
      await getPool?.().end();
    } finally {
      pg?.stop();
    }
  });

  const binding = {
    site: "staging",
    action: "release.run",
    plan_sha256: "a".repeat(64),
    commits: { tooling: "1".repeat(40) },
    digests: { runner: "b".repeat(64) },
  };

  it("exactly one of many concurrent consumes succeeds", async () => {
    // e.g. two copies of the same runner started at once
    const runner = randomUUID();
    const { approval_id } = await store.createReleaseApprovalLocal({
      account_id: randomUUID(),
      binding,
      reason: "synthetic concurrency check",
      consumer_account_id: runner,
    });
    const runners = Array.from({ length: 12 }, () => runner);
    const results = await Promise.allSettled(
      runners.map((account_id) =>
        store.consumeReleaseApprovalLocal({ account_id, approval_id, binding }),
      ),
    );
    const ok = results.filter((r) => r.status === "fulfilled");
    expect(ok).toHaveLength(1);
    for (const r of results) {
      if (r.status === "rejected") {
        expect(r.reason).toMatchObject({ rejection: "consumed" });
      }
    }
    const { rows } = await getPool().query(
      `SELECT event, count(*)::int AS n FROM release_approval_events
        WHERE approval_id=$1 GROUP BY event ORDER BY event COLLATE "C"`,
      [approval_id],
    );
    expect(rows).toEqual([
      { event: "consume_rejected", n: runners.length - 1 },
      { event: "consumed", n: 1 },
      { event: "created", n: 1 },
    ]);
    const winner = (ok[0] as PromiseFulfilledResult<any>).value.consumed_by;
    const { rows: approval } = await getPool().query(
      "SELECT consumed_by FROM release_approvals WHERE approval_id=$1",
      [approval_id],
    );
    expect(approval[0].consumed_by).toBe(winner);
  }, 60_000);
});
