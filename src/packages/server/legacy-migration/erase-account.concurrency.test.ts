/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Legacy account erasure and its writers under real lock contention: these
// need concurrent transactions, hence a real PostgreSQL (PGlite has a single
// connection); the suite skips itself when the server binaries are missing.

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  postgresBinDir,
  startRealPostgres,
  type RealPostgres,
} from "@cocalc/server/test/real-postgres";
import { uuid } from "@cocalc/util/misc";

const describeRealPostgres = postgresBinDir() ? describe : describe.skip;

describeRealPostgres("legacy account erasure: lock contention", () => {
  let pg: RealPostgres;
  let getPool: any;
  let getTransactionClient: any;
  let erasure: typeof import("./erase-account");
  let legacy: typeof import(".");
  let stripeCsv: typeof import("./import-stripe-subscriptions-csv");
  let dir: string;

  beforeAll(async () => {
    // a dedicated database: the ephemeral test database allows only two
    // connections, too few here
    pg = startRealPostgres("legacy_erasure_concurrency_test");
    const pool = await import("@cocalc/database/pool");
    getPool = pool.default;
    getTransactionClient = pool.getTransactionClient;
    const { SCHEMA } = await import("@cocalc/util/db-schema");
    const { syncSchema } =
      await import("@cocalc/database/postgres/schema/sync");
    await syncSchema(SCHEMA);
    await getPool().query(`
      CREATE TABLE IF NOT EXISTS legacy_migration_raw_records (
        source VARCHAR(64) NOT NULL,
        legacy_id TEXT NOT NULL,
        payload JSONB NOT NULL,
        created TIMESTAMP NOT NULL DEFAULT NOW(),
        updated TIMESTAMP NOT NULL DEFAULT NOW(),
        PRIMARY KEY (source, legacy_id)
      )`);
    erasure = await import("./erase-account");
    legacy = await import(".");
    stripeCsv = await import("./import-stripe-subscriptions-csv");
  }, 120_000);

  afterAll(async () => {
    try {
      await getPool?.().end();
    } finally {
      pg?.stop();
    }
  });

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "legacy-erasure-concurrency-"));
    for (const table of [
      "legacy_migration_raw_records",
      "legacy_migration_account_links",
      "legacy_migration_accounts",
    ]) {
      await getPool().query(`DELETE FROM ${table}`);
    }
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  // wait until a lock request the holder blocks is queued (asked on the
  // holder's own connection)
  async function waitForBlockedLock(holder: any, mode: string) {
    for (let i = 0; ; i++) {
      const { rows } = await holder.query(
        `SELECT 1 FROM pg_locks
          WHERE locktype = 'advisory' AND mode = $1 AND NOT granted
            AND pg_blocking_pids(pid) @> ARRAY[pg_backend_pid()]`,
        [mode],
      );
      if (rows.length > 0) return;
      if (i > 200) throw new Error(`no ${mode} request queued`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  async function rawIds(): Promise<string[]> {
    const { rows } = await getPool().query(
      `SELECT source || ':' || legacy_id AS id
         FROM legacy_migration_raw_records ORDER BY 1`,
    );
    return rows.map(({ id }) => id);
  }

  it("links on the caller's locked transaction, so a queued erasure can't hang it", async () => {
    await getPool().query(
      `INSERT INTO legacy_migration_accounts
         (legacy_account_id, email_address, metadata, created, updated)
       VALUES ('a1', 'a1@example.com', '{}'::jsonb, NOW(), NOW())`,
    );
    const current = uuid();
    await getPool().query(
      `INSERT INTO accounts (account_id, email_address, email_address_verified, created)
       VALUES ($1, 'a1@example.com', '{"a1@example.com": true}'::jsonb, NOW())`,
      [current],
    );
    const holder = await getTransactionClient();
    const queuedErasure = await getTransactionClient();
    try {
      await erasure.lockLegacyMigrationWriter(holder);
      // an erasure queues behind the holder's shared lock
      const queued = queuedErasure.query("SELECT pg_advisory_xact_lock($1)", [
        erasure.LEGACY_MIGRATION_WRITER_LOCK,
      ]);
      await waitForBlockedLock(holder, "ExclusiveLock");
      // a second shared lock would now wait behind the erasure
      const linked = await Promise.race([
        legacy.ensureVerifiedEmailLinks(current, holder).then(() => true),
        new Promise((resolve) => setTimeout(() => resolve(false), 5000)),
      ]);
      expect(linked).toBe(true);
      const { rows } = await holder.query(
        `SELECT 1 FROM legacy_migration_account_links
          WHERE legacy_account_id='a1' AND account_id=$1`,
        [current],
      );
      expect(rows).toHaveLength(1);
      await holder.query("COMMIT");
      await queued;
      await queuedErasure.query("COMMIT");
    } finally {
      holder.release();
      queuedErasure.release();
      await getPool().query("DELETE FROM accounts WHERE account_id=$1", [
        current,
      ]);
    }
  }, 30_000);

  it("an import waiting on an erasure's lock then skips the erased account's records", async () => {
    const file = join(dir, "stripe_subscriptions.csv");
    await writeFile(
      file,
      [
        "id,Customer ID,Customer Email,Plan,Status",
        "c-1,cus_gone,someone@example.com,p,active",
        "c-2,cus_other,other@example.com,p,active",
      ].join("\n") + "\n",
    );
    const blocker = await getTransactionClient();
    const log = jest.spyOn(console, "log").mockImplementation(() => {});
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    let importing: Promise<void> | undefined;
    try {
      await blocker.query("SELECT pg_advisory_xact_lock($1)", [
        erasure.LEGACY_MIGRATION_WRITER_LOCK,
      ]);
      importing = stripeCsv.runStripeSubscriptionsCsvImport([
        "--file",
        file,
        "--apply",
      ]);
      importing.catch(() => {});
      await waitForBlockedLock(blocker, "ShareLock");
      // an erasure of the account with customer cus_gone commits meanwhile
      await blocker.query(
        `INSERT INTO legacy_migration_accounts
           (legacy_account_id, stripe_customer_id, metadata, created, updated)
         VALUES ('gone', 'cus_gone', '{"erased":{}}'::jsonb, NOW(), NOW())`,
      );
      await blocker.query("COMMIT");
    } catch (err) {
      await blocker.query("ROLLBACK");
      throw err;
    } finally {
      blocker.release();
    }
    try {
      await importing;
      const logged = log.mock.calls.map((c) => `${c[0]}`).join("\n");
      expect(logged).toMatch(
        /processed 2 raw record\(s\): wrote 1, held back 1/,
      );
    } finally {
      log.mockRestore();
      warn.mockRestore();
    }
    expect(await rawIds()).toEqual(["stripe_subscriptions:c-2"]);
  }, 30_000);
});
