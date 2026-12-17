/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

/*
Commercial receivables tables were created with a column-level
CHECK (currency = 'usd'). Schema sync only emits column checks when a table is
created, so deployed databases need this explicit, idempotent migration to
replace that USD-only guard with the named allowlist check declared in
util/db-schema/commercial-orders.ts.
*/

import type { Client } from "@cocalc/database/pool";
import { COMMERCIAL_CURRENCY_CHECK_EXPRESSION } from "@cocalc/util/commercial-orders";
import {
  COMMERCIAL_CURRENCY_TABLES,
  commercialCurrencyConstraintName,
  legacyCommercialCurrencyConstraintName,
} from "@cocalc/util/db-schema/commercial-orders";
import type { CommercialCurrencyTable } from "@cocalc/util/db-schema/commercial-orders";

type DatabaseClient = Pick<Client, "query">;

interface TableState {
  table: CommercialCurrencyTable;
  table_exists: boolean;
  allowlist_exists: boolean;
  allowlist_validated: boolean;
  legacy_exists: boolean;
}

async function tableState(
  db: DatabaseClient,
  table: CommercialCurrencyTable,
): Promise<TableState> {
  const { rows } = await db.query<Omit<TableState, "table">>(
    `SELECT
       to_regclass($1) IS NOT NULL AS table_exists,
       EXISTS (
         SELECT 1 FROM pg_constraint
          WHERE conname=$2 AND contype='c'
            AND conrelid=to_regclass($1)
       ) AS allowlist_exists,
       COALESCE((
         SELECT convalidated FROM pg_constraint
          WHERE conname=$2 AND contype='c'
            AND conrelid=to_regclass($1)
       ), false) AS allowlist_validated,
       EXISTS (
         SELECT 1 FROM pg_constraint
          WHERE conname=$3 AND contype='c'
            AND conrelid=to_regclass($1)
       ) AS legacy_exists`,
    [
      table,
      commercialCurrencyConstraintName(table),
      legacyCommercialCurrencyConstraintName(table),
    ],
  );
  return {
    table,
    ...(rows[0] ?? {
      table_exists: false,
      allowlist_exists: false,
      allowlist_validated: false,
      legacy_exists: false,
    }),
  };
}

function needsSync(state: TableState): boolean {
  return (
    state.table_exists &&
    (!state.allowlist_exists ||
      !state.allowlist_validated ||
      state.legacy_exists)
  );
}

async function allStates(db: DatabaseClient): Promise<TableState[]> {
  const states: TableState[] = [];
  for (const table of COMMERCIAL_CURRENCY_TABLES) {
    states.push(await tableState(db, table));
  }
  return states;
}

export async function ensureCommercialCurrencySchema(
  db: DatabaseClient,
): Promise<void> {
  if (!(await allStates(db)).some(needsSync)) {
    return;
  }

  await db.query("BEGIN");
  try {
    await db.query("SET LOCAL lock_timeout='5s'");
    for (const state of await allStates(db)) {
      if (!needsSync(state)) continue;
      const { table } = state;
      const name = commercialCurrencyConstraintName(table);
      if (!state.allowlist_exists) {
        await db.query(
          `ALTER TABLE ${table}
             ADD CONSTRAINT ${name}
             CHECK (${COMMERCIAL_CURRENCY_CHECK_EXPRESSION}) NOT VALID`,
        );
      }
      if (!state.allowlist_validated) {
        await db.query(`ALTER TABLE ${table} VALIDATE CONSTRAINT ${name}`);
      }
      // The legacy column-level check only allowed USD. Remove it only after
      // the replacement allowlist has been validated.
      await db.query(
        `ALTER TABLE ${table}
           DROP CONSTRAINT IF EXISTS ${legacyCommercialCurrencyConstraintName(
             table,
           )}`,
      );
    }
    await db.query("COMMIT");
  } catch (err) {
    await db.query("ROLLBACK");
    throw err;
  }
}

export async function commercialCurrencySchemaNeedsSync(
  db: DatabaseClient,
): Promise<boolean> {
  return (await allStates(db)).some(needsSync);
}
