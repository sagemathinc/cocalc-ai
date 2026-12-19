/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { randomUUID } from "node:crypto";
import { Client, Pool } from "pg";
import {
  managedPostgresTestDatabase,
  waitForLockWaiters,
} from "../test/real-postgres";

// Opt-in real PostgreSQL test (COCALC_TEST_MANAGED_POSTGRES_DB, or a
// throwaway server where the machine has PostgreSQL, as CI's image does):
// the one place a VM or volume is removed decides under a BLOCKING row
// lock. While another transaction holds the row, the decision waits for it
// (a batch revert skips it), then decides on the row as it is. Two real
// connections are needed (not possible with an in-process database).
const database = managedPostgresTestDatabase("compute_deletion_decision_test");
const describePostgres = database ? describe : describe.skip;
const schema = `deletion_decision_${randomUUID().replaceAll("-", "")}`;
let pool: Pool;

jest.mock("@cocalc/database/pool", () => ({
  __esModule: true,
  default: () => pool,
}));
jest.mock("@cocalc/backend/logger", () => ({
  __esModule: true,
  default: () => ({
    info: () => {},
    warn: () => {},
    debug: () => {},
    error: () => {},
  }),
}));

import {
  decideVmDeletion,
  decideVolumeDeletion,
  revertLegacySystemDeletions,
  revertLegacySystemVolumeDeletions,
} from "./db";

describePostgres(
  "removal decided under a blocking row lock (real PostgreSQL)",
  () => {
    const options = () => ({
      database,
      options: `-c search_path=${schema} -c statement_timeout=15000`,
    });

    beforeAll(async () => {
      const admin = new Pool({ database });
      try {
        await admin.query(`CREATE SCHEMA ${schema}`);
      } finally {
        await admin.end();
      }
      pool = new Pool({ ...options(), max: 4 });
      // the columns used here, as in util/db-schema
      await pool.query(`
      CREATE TABLE compute_vms(id uuid PRIMARY KEY, state text,
        desired_state text, metadata jsonb, error text, expires_at timestamp,
        deleted_at timestamp, updated_at timestamp);
      CREATE TABLE compute_volumes(id uuid PRIMARY KEY, state text,
        desired_state text, metadata jsonb, deleted_at timestamp,
        updated_at timestamp);
      CREATE TABLE compute_resource_events(id uuid PRIMARY KEY,
        resource_kind text, resource_id uuid, action text);
      CREATE TABLE compute_resource_work(id uuid PRIMARY KEY,
        resource_id uuid, action text, idempotency_key text);
    `);
    });

    afterAll(async () => {
      await pool?.query(`DROP SCHEMA ${schema} CASCADE`);
      await pool?.end();
    });

    /** Another transaction, on a connection of its own, holding the row; it
     * is always rolled back and closed, even if an assertion fails. */
    async function holdRow(
      table: "compute_vms" | "compute_volumes",
      id: string,
    ) {
      const other = new Client(options());
      await other.connect();
      await other.query("BEGIN");
      await other.query(`SELECT 1 FROM ${table} WHERE id=$1 FOR UPDATE`, [id]);
      let open = true;
      return {
        commit: async () => {
          open = false;
          await other.query("COMMIT");
        },
        close: async () => {
          if (open) await other.query("ROLLBACK").catch(() => {});
          await other.end().catch(() => {});
        },
      };
    }

    it("a VM: the batch skips the held row, the removal's decision waits, then keeps a system deletion (reverted)", async () => {
      const id = randomUUID();
      // the system's expiry deletion before stop-first
      await pool.query(
        `INSERT INTO compute_vms VALUES ($1,'deleting','deleted','{}','lease expired',
         NOW() - interval '1 hour', NULL, NOW())`,
        [id],
      );
      const other = await holdRow("compute_vms", id);
      try {
        expect(await revertLegacySystemDeletions()).toEqual([]);
        const decision = decideVmDeletion(id);
        // it waits for the row, not for anything else
        await waitForLockWaiters((sql) => pool.query(sql), 1, 10_000);
        await other.commit();
        expect(await decision).toEqual({ decision: "keep", reverted: true });
      } finally {
        await other.close();
      }
      const { rows } = await pool.query(
        "SELECT desired_state FROM compute_vms WHERE id=$1",
        [id],
      );
      expect(rows[0].desired_state).toBe("stopped");
    }, 30_000);

    it("a volume: the same", async () => {
      const id = randomUUID();
      await pool.query(
        `INSERT INTO compute_volumes VALUES ($1,'deleting','deleted',
         '{"billing":{"enforcement":{"state":"unfunded"}}}', NULL, NOW())`,
        [id],
      );
      const other = await holdRow("compute_volumes", id);
      try {
        expect(await revertLegacySystemVolumeDeletions()).toEqual([]);
        const decision = decideVolumeDeletion(id);
        await waitForLockWaiters((sql) => pool.query(sql), 1, 10_000);
        await other.commit();
        expect(await decision).toEqual({ decision: "keep", reverted: true });
      } finally {
        await other.close();
      }
      const { rows } = await pool.query(
        "SELECT desired_state FROM compute_volumes WHERE id=$1",
        [id],
      );
      expect(rows[0].desired_state).toBe("ready");
    }, 30_000);

    it("(control) an explicit deletion held by another transaction: the decision waits, then deletes", async () => {
      const id = randomUUID();
      await pool.query(
        `INSERT INTO compute_vms VALUES ($1,'deleting','deleted',
         '{"delete_requested_by":"human"}', NULL, NULL, NULL, NOW())`,
        [id],
      );
      const other = await holdRow("compute_vms", id);
      try {
        const decision = decideVmDeletion(id);
        await waitForLockWaiters((sql) => pool.query(sql), 1, 10_000);
        await other.commit();
        expect((await decision).decision).toBe("delete");
      } finally {
        await other.close();
      }
    }, 30_000);
  },
);
