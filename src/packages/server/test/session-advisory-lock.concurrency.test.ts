/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

// What really happens to a session lock when PostgreSQL ends its connection.
// Needs a real PostgreSQL (PGlite has no connections); skips itself when the
// server binaries are not installed.

import {
  postgresBinDir,
  startRealPostgres,
  type RealPostgres,
} from "@cocalc/server/test/real-postgres";

const describeRealPostgres = postgresBinDir() ? describe : describe.skip;
const KEY = "session-advisory-lock-test";

describeRealPostgres("withSessionAdvisoryLock on a real PostgreSQL", () => {
  const originalEnv = { ...process.env };
  let postgres: RealPostgres | undefined;
  let pool: typeof import("@cocalc/database/pool");
  let db: ReturnType<typeof import("@cocalc/database/pool").default>;

  beforeAll(async () => {
    postgres = startRealPostgres("session_advisory_lock_test");
    pool = await import("@cocalc/database/pool");
    db = pool.default({ ensureExists: false });
  }, 60_000);

  afterAll(async () => {
    await db?.end();
    postgres?.stop();
    process.env = originalEnv;
  });

  async function endLockConnection() {
    const { rows } = await db.query(
      `SELECT pg_terminate_backend(pid) AS ended FROM pg_locks
        WHERE locktype='advisory' AND granted
          AND database=(SELECT oid FROM pg_database WHERE datname=current_database())`,
    );
    expect(rows).toEqual([{ ended: true }]);
  }

  it("reports a lock lost during the work, and the next holder can take it", async () => {
    const err = await pool
      .withSessionAdvisoryLock({
        lockKey: KEY,
        fn: async () => {
          await endLockConnection();
          // The lock is free for others while this work still runs.
          for (let i = 0; i < 100; i++) {
            const second = await pool.withSessionAdvisoryLock({
              lockKey: KEY,
              fn: async () => "second",
            });
            if (second === "second") return "first";
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
          throw new Error("the lock was not released");
        },
      })
      .catch((err) => err);
    expect(err).toMatchObject({ code: pool.SESSION_LOCK_LOST });
  }, 30_000);

  it("runs normally afterwards", async () => {
    await expect(
      pool.withSessionAdvisoryLock({ lockKey: KEY, fn: async () => "done" }),
    ).resolves.toBe("done");
  });
});
