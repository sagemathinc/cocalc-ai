/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

import getPool, { initEphemeralDatabase } from "@cocalc/database/pool";
import { testCleanup } from "@cocalc/database/test-utils";
import {
  COMMERCIAL_CURRENCY_TABLES,
  commercialCurrencyConstraintName,
  legacyCommercialCurrencyConstraintName,
} from "@cocalc/util/db-schema/commercial-orders";
import { uuid } from "@cocalc/util/misc";
import { SCHEMA } from "@cocalc/util/schema";
import {
  commercialCurrencySchemaNeedsSync,
  ensureCommercialCurrencySchema,
} from "./commercial-currency";
import { schemaNeedsSync, syncSchema } from "./sync";
import type { DBSchema } from "./types";

beforeAll(async () => {
  await initEphemeralDatabase({});
}, 15_000);

afterAll(async () => {
  await testCleanup();
});

async function insertPayment(currency: string): Promise<string> {
  const id = uuid();
  await getPool().query(
    `INSERT INTO commercial_payments
       (id,commercial_order_id,provider,status,amount,currency,received_at,
        method,recorded_by_account_id,evidence_reference,idempotency_key,
        created_at,updated_at)
     VALUES ($1,$2,'manual','succeeded',10,$3,NOW(),'wire',$4,'test-ref',$5,
             NOW(),NOW())`,
    [id, uuid(), currency, uuid(), uuid()],
  );
  return id;
}

describe("commercial currency guard", () => {
  it("fresh schema allows the currency allowlist without a legacy USD guard", async () => {
    const client = await getPool().connect();
    try {
      expect(await commercialCurrencySchemaNeedsSync(client)).toBe(false);
    } finally {
      client.release();
    }
  });

  it("replaces the legacy USD-only guards on all receivables tables", async () => {
    const pool = getPool();
    for (const table of COMMERCIAL_CURRENCY_TABLES) {
      await pool.query(
        `ALTER TABLE ${table}
           DROP CONSTRAINT IF EXISTS ${commercialCurrencyConstraintName(table)}`,
      );
      await pool.query(
        `ALTER TABLE ${table}
           ADD CONSTRAINT ${legacyCommercialCurrencyConstraintName(table)}
           CHECK (currency = 'usd')`,
      );
    }
    await expect(insertPayment("gbp")).rejects.toThrow();

    const client = await pool.connect();
    try {
      expect(await commercialCurrencySchemaNeedsSync(client)).toBe(true);
      await ensureCommercialCurrencySchema(client);
      expect(await commercialCurrencySchemaNeedsSync(client)).toBe(false);
      // idempotent
      await ensureCommercialCurrencySchema(client);
      expect(await commercialCurrencySchemaNeedsSync(client)).toBe(false);
    } finally {
      client.release();
    }

    for (const table of COMMERCIAL_CURRENCY_TABLES) {
      const { rows } = await pool.query(
        `SELECT conname,convalidated
           FROM pg_constraint
          WHERE conrelid=to_regclass($1)
            AND conname IN ($2,$3)`,
        [
          table,
          commercialCurrencyConstraintName(table),
          legacyCommercialCurrencyConstraintName(table),
        ],
      );
      expect(rows).toEqual([
        {
          conname: commercialCurrencyConstraintName(table),
          convalidated: true,
        },
      ]);
    }

    const usd = await insertPayment("usd");
    const gbp = await insertPayment("gbp");
    await expect(insertPayment("eur")).rejects.toThrow();
    await pool.query("DELETE FROM commercial_payments WHERE id = ANY($1)", [
      [usd, gbp],
    ]);
  });

  it("also removes a renamed USD-only check and serializes concurrent syncs", async () => {
    const pool = getPool();
    for (const table of COMMERCIAL_CURRENCY_TABLES) {
      await pool.query(
        `ALTER TABLE ${table}
           DROP CONSTRAINT IF EXISTS ${commercialCurrencyConstraintName(table)}`,
      );
      await pool.query(
        `ALTER TABLE ${table}
           ADD CONSTRAINT ${table}_renamed_usd_only CHECK (currency = 'usd')`,
      );
    }
    await expect(insertPayment("gbp")).rejects.toThrow();

    // two schema syncs at once, as when two hubs start together
    const a = await pool.connect();
    const b = await pool.connect();
    try {
      await Promise.all([
        ensureCommercialCurrencySchema(a),
        ensureCommercialCurrencySchema(b),
      ]);
      expect(await commercialCurrencySchemaNeedsSync(a)).toBe(false);
    } finally {
      a.release();
      b.release();
    }

    for (const table of COMMERCIAL_CURRENCY_TABLES) {
      const { rows } = await pool.query(
        `SELECT conname FROM pg_constraint
          WHERE conrelid=to_regclass($1) AND conname=$2`,
        [table, `${table}_renamed_usd_only`],
      );
      expect(rows).toEqual([]);
    }
    const gbp = await insertPayment("gbp");
    await pool.query("DELETE FROM commercial_payments WHERE id=$1", [gbp]);
  });

  describe("identifies checks by definition", () => {
    type Table = (typeof COMMERCIAL_CURRENCY_TABLES)[number];
    type DatabaseClient = Parameters<typeof ensureCommercialCurrencySchema>[0];

    // Each table gets exactly the legacy guard (under its reserved name) and
    // no allowlist check; extra checks from earlier tests are removed.
    async function resetToLegacy(): Promise<void> {
      const pool = getPool();
      for (const table of COMMERCIAL_CURRENCY_TABLES) {
        for (const name of [
          commercialCurrencyConstraintName(table),
          legacyCommercialCurrencyConstraintName(table),
          `${table}_usd_cap`,
          `${table}_renamed_usd_only`,
        ]) {
          await pool.query(
            `ALTER TABLE ${table} DROP CONSTRAINT IF EXISTS ${name}`,
          );
        }
        await pool.query(
          `ALTER TABLE ${table}
             ADD CONSTRAINT ${legacyCommercialCurrencyConstraintName(table)}
             CHECK (currency = 'usd')`,
        );
      }
    }

    // all checks per table as "<name> <definition>"
    async function checks(): Promise<Record<string, string[]>> {
      const result: Record<string, string[]> = {};
      for (const table of COMMERCIAL_CURRENCY_TABLES) {
        const { rows } = await getPool().query(
          `SELECT conname::text || ' ' || pg_get_constraintdef(oid) AS c
             FROM pg_constraint
            WHERE conrelid=to_regclass($1) AND contype='c'
            ORDER BY conname`,
          [table],
        );
        result[table] = rows.map(({ c }) => c);
      }
      return result;
    }

    function names(defs: string[]): string[] {
      return defs.map((c) => c.split(" ")[0]);
    }

    async function withClient<T>(
      f: (client: DatabaseClient) => Promise<T>,
    ): Promise<T> {
      const client = await getPool().connect();
      try {
        return await f(client);
      } finally {
        client.release();
      }
    }

    afterAll(async () => {
      // leave the normal migrated state for the tests below
      await resetToLegacy();
      await withClient(ensureCommercialCurrencySchema);
    });

    it("matches PostgreSQL's rendering of the legacy varchar guard", async () => {
      await resetToLegacy();
      const { rows } = await getPool().query(
        `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
          WHERE conrelid='commercial_payments'::regclass AND conname=$1`,
        [legacyCommercialCurrencyConstraintName("commercial_payments")],
      );
      expect(rows[0].def).toBe("CHECK (((currency)::text = 'usd'::text))");
    });

    it("preserves unrelated checks that mention currency and usd", async () => {
      await resetToLegacy();
      const pool = getPool();
      for (const table of COMMERCIAL_CURRENCY_TABLES) {
        await pool.query(
          `ALTER TABLE ${table} ADD CONSTRAINT ${table}_usd_cap
             CHECK (currency <> 'usd' OR ${
               table === "commercial_payments"
                 ? "amount <= 1000"
                 : "length(currency) = 3"
             })`,
        );
      }
      await withClient(async (client) => {
        expect(await commercialCurrencySchemaNeedsSync(client)).toBe(true);
        await ensureCommercialCurrencySchema(client);
        expect(await commercialCurrencySchemaNeedsSync(client)).toBe(false);
      });
      const migrated = await checks();
      for (const table of COMMERCIAL_CURRENCY_TABLES) {
        expect(names(migrated[table])).toContain(`${table}_usd_cap`);
        expect(names(migrated[table])).toContain(
          commercialCurrencyConstraintName(table),
        );
        expect(names(migrated[table])).not.toContain(
          legacyCommercialCurrencyConstraintName(table),
        );
      }

      // The reviewer's case: the cap is added to an already migrated table.
      await pool.query(
        "ALTER TABLE commercial_payments DROP CONSTRAINT commercial_payments_usd_cap",
      );
      await pool.query(
        `ALTER TABLE commercial_payments ADD CONSTRAINT commercial_payments_usd_cap
           CHECK (currency <> 'usd' OR amount <= 1000)`,
      );
      await withClient(async (client) => {
        expect(await commercialCurrencySchemaNeedsSync(client)).toBe(false);
        await ensureCommercialCurrencySchema(client);
        expect(await commercialCurrencySchemaNeedsSync(client)).toBe(false);
      });
      expect(await checks()).toEqual(migrated);
    });

    it("removes an exact legacy check under any name", async () => {
      await resetToLegacy();
      const pool = getPool();
      for (const table of COMMERCIAL_CURRENCY_TABLES) {
        await pool.query(
          `ALTER TABLE ${table}
             RENAME CONSTRAINT ${legacyCommercialCurrencyConstraintName(table)}
             TO ${table}_renamed_usd_only`,
        );
      }
      await withClient(async (client) => {
        expect(await commercialCurrencySchemaNeedsSync(client)).toBe(true);
        await ensureCommercialCurrencySchema(client);
        expect(await commercialCurrencySchemaNeedsSync(client)).toBe(false);
      });
      const after = await checks();
      for (const table of COMMERCIAL_CURRENCY_TABLES) {
        expect(names(after[table])).not.toContain(`${table}_renamed_usd_only`);
        expect(names(after[table])).toContain(
          commercialCurrencyConstraintName(table),
        );
      }
    });

    // All four tables start with the legacy guard; one table additionally
    // gets an unexpected definition under a reserved name.
    async function expectRefused(
      table: Table,
      name: string,
      expression: string,
    ): Promise<void> {
      await resetToLegacy();
      const pool = getPool();
      await pool.query(
        `ALTER TABLE ${table} DROP CONSTRAINT IF EXISTS ${name}`,
      );
      await pool.query(
        `ALTER TABLE ${table} ADD CONSTRAINT ${name} CHECK (${expression})`,
      );
      const before = await checks();
      await withClient(async (client) => {
        expect(await commercialCurrencySchemaNeedsSync(client)).toBe(true);
        await expect(ensureCommercialCurrencySchema(client)).rejects.toThrow(
          new RegExp(`refusing.*${table}\\.${name} has unexpected definition`),
        );
        // still reported as needing sync, not silently considered done
        expect(await commercialCurrencySchemaNeedsSync(client)).toBe(true);
      });
      // nothing changed on any table, including the ones processed before
      // the offending one
      expect(await checks()).toEqual(before);
    }

    it("refuses a wrong definition under the reserved allowlist name on the last table", async () => {
      await expectRefused(
        "commercial_payments",
        commercialCurrencyConstraintName("commercial_payments"),
        "currency <> ''",
      );
      // the legacy guard is still in force
      await expect(insertPayment("eur")).rejects.toThrow();
      await expect(insertPayment("gbp")).rejects.toThrow();
    });

    it("refuses a wrong definition under the reserved allowlist name on the first table", async () => {
      await expectRefused(
        "commercial_orders",
        commercialCurrencyConstraintName("commercial_orders"),
        "currency IN ('usd','gbp','eur')",
      );
    });

    it("refuses a wrong definition under the reserved legacy name", async () => {
      await expectRefused(
        "commercial_payments",
        legacyCommercialCurrencyConstraintName("commercial_payments"),
        "currency <> 'usd' OR amount <= 1000",
      );
    });

    it("refuses through the real syncSchema without changing any table", async () => {
      await resetToLegacy();
      await getPool().query(
        `ALTER TABLE commercial_payments
           ADD CONSTRAINT ${commercialCurrencyConstraintName("commercial_payments")}
           CHECK (currency <> '')`,
      );
      const before = await checks();
      const schema: DBSchema = Object.fromEntries(
        COMMERCIAL_CURRENCY_TABLES.map((table) => [table, SCHEMA[table]]),
      );
      expect(await schemaNeedsSync(schema)).toBe(true);
      await expect(syncSchema(schema)).rejects.toThrow(/refusing/);
      expect(await checks()).toEqual(before);
    });
  });

  describe("through the real syncSchema", () => {
    // Only the four receivables tables: the full schema is not needed to
    // exercise the ordering of the currency step vs. generic constraints.
    const schema: DBSchema = Object.fromEntries(
      COMMERCIAL_CURRENCY_TABLES.map((table) => [table, SCHEMA[table]]),
    );

    async function installLegacyGuards(): Promise<void> {
      const pool = getPool();
      for (const table of COMMERCIAL_CURRENCY_TABLES) {
        await pool.query(
          `ALTER TABLE ${table}
             DROP CONSTRAINT IF EXISTS ${commercialCurrencyConstraintName(table)}`,
        );
        await pool.query(
          `ALTER TABLE ${table}
             DROP CONSTRAINT IF EXISTS ${legacyCommercialCurrencyConstraintName(table)}`,
        );
        await pool.query(
          `ALTER TABLE ${table}
             ADD CONSTRAINT ${legacyCommercialCurrencyConstraintName(table)}
             CHECK (currency = 'usd')`,
        );
      }
    }

    async function currencyChecks(): Promise<
      Record<string, { conname: string; convalidated: boolean }[]>
    > {
      const result: Record<
        string,
        { conname: string; convalidated: boolean }[]
      > = {};
      for (const table of COMMERCIAL_CURRENCY_TABLES) {
        const { rows } = await getPool().query(
          `SELECT conname,convalidated FROM pg_constraint
            WHERE conrelid=to_regclass($1) AND contype='c'
              AND conname IN ($2,$3)
            ORDER BY conname`,
          [
            table,
            commercialCurrencyConstraintName(table),
            legacyCommercialCurrencyConstraintName(table),
          ],
        );
        result[table] = rows;
      }
      return result;
    }

    function expectOnly(
      checks: Awaited<ReturnType<typeof currencyChecks>>,
      name: (table: (typeof COMMERCIAL_CURRENCY_TABLES)[number]) => string,
    ): void {
      for (const table of COMMERCIAL_CURRENCY_TABLES) {
        expect(checks[table]).toEqual([
          { conname: name(table), convalidated: true },
        ]);
      }
    }

    it("migrates legacy USD-only guards and is idempotent", async () => {
      await installLegacyGuards();
      expect(await schemaNeedsSync(schema)).toBe(true);

      await syncSchema(schema);
      expectOnly(await currencyChecks(), commercialCurrencyConstraintName);
      expect(await schemaNeedsSync(schema)).toBe(false);

      await syncSchema(schema);
      expectOnly(await currencyChecks(), commercialCurrencyConstraintName);
      expect(await schemaNeedsSync(schema)).toBe(false);

      const gbp = await insertPayment("gbp");
      await expect(insertPayment("eur")).rejects.toThrow();
      await getPool().query("DELETE FROM commercial_payments WHERE id=$1", [
        gbp,
      ]);
    });

    // Transaction boundary: the currency step adds, validates and drops the
    // legacy guards on all four tables in ONE transaction with a 5s
    // lock_timeout, and runs before generic constraint convergence. If any
    // table's lock cannot be acquired, nothing is changed on any table and
    // syncSchema fails (the hub start retries). In particular the generic
    // pass must not have already added allowlist checks to the other tables.
    // Needs a second real session holding a table lock; PGlite (the default
    // `pnpm test` backend in CI) is a single embedded session, so the lock
    // never times out there. Run with test:psql against real PostgreSQL.
    const realPostgresIt = process.env.COCALC_TEST_USE_PGLITE ? it.skip : it;
    realPostgresIt(
      "rolls back all four tables on lock_timeout, then a retry succeeds",
      async () => {
        await installLegacyGuards();
        const holder = await getPool().connect();
        try {
          await holder.query("BEGIN");
          // ACCESS SHARE only conflicts with the ACCESS EXCLUSIVE lock that
          // ALTER TABLE ... ADD CONSTRAINT needs.
          await holder.query(
            "LOCK TABLE commercial_payments IN ACCESS SHARE MODE",
          );
          await expect(syncSchema(schema)).rejects.toThrow(/lock timeout/i);
          expectOnly(
            await currencyChecks(),
            legacyCommercialCurrencyConstraintName,
          );
        } finally {
          await holder.query("ROLLBACK");
          holder.release();
        }

        await syncSchema(schema);
        expectOnly(await currencyChecks(), commercialCurrencyConstraintName);
        expect(await schemaNeedsSync(schema)).toBe(false);
      },
      30_000,
    );
  });
});
