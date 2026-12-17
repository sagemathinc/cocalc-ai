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
import {
  commercialCurrencySchemaNeedsSync,
  ensureCommercialCurrencySchema,
} from "./commercial-currency";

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
});
