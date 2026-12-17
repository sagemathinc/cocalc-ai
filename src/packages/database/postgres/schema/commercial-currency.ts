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

Checks are identified by definition, not by substring matching:

- A check is "legacy" (and dropped) only if its expression is exactly the
  single-column CHECK (currency = 'usd'), whatever its name. Every other check
  on these tables (e.g. CHECK (currency <> 'usd' OR amount <= 1000)) is kept.
- The reserved names <table>_currency_allowlist_check and
  <table>_currency_check must carry exactly the expected allowlist resp.
  legacy expression. Anything else under those names is a conflict: the
  migration refuses before changing any table, and the NeedsSync probe
  reports true so that syncSchema runs and surfaces the error.

Expected expressions are rendered by PostgreSQL itself: a session-local temp
table with a currency column of the same type as the real table gets the
expected checks, and pg_get_expr(conbin) of those is compared with
pg_get_expr(conbin) of the real checks. This is independent of how the server
version rewrites the expression for the column type (varchar(3) renders as
((currency)::text = 'usd'::text), text as (currency = 'usd'::text)), and
pg_get_expr omits the NOT VALID suffix that pg_get_constraintdef appends.
*/

import getLogger from "@cocalc/backend/logger";
import type { Client } from "@cocalc/database/pool";
import { COMMERCIAL_CURRENCY_CHECK_EXPRESSION } from "@cocalc/util/commercial-orders";
import {
  COMMERCIAL_CURRENCY_TABLES,
  commercialCurrencyConstraintName,
  legacyCommercialCurrencyConstraintName,
} from "@cocalc/util/db-schema/commercial-orders";
import type { CommercialCurrencyTable } from "@cocalc/util/db-schema/commercial-orders";
import { uuid } from "@cocalc/util/misc";

const log = getLogger("db:schema:commercial-currency");

type DatabaseClient = Pick<Client, "query">;

// The original column-level guard.
const LEGACY_CHECK_EXPRESSION = "currency = 'usd'";

interface TableState {
  table: CommercialCurrencyTable;
  table_exists: boolean;
  allowlist_exists: boolean;
  allowlist_validated: boolean;
  // checks whose expression is exactly the legacy USD-only guard, whatever
  // their name (normally the auto-named <table>_currency_check)
  legacy_names: string[];
  // unexpected constraints under the reserved names; non-empty means the
  // migration must refuse
  conflicts: string[];
}

interface ExistingConstraint {
  conname: string;
  contype: string;
  convalidated: boolean;
  expr: string | null;
  def: string;
}

// Serializes concurrent schema syncs (e.g. two hubs starting at once), so a
// second process re-reads the state after the first one committed.
const MIGRATION_LOCK_KEY = "cocalc:commercial-currency-allowlist";

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

// Have PostgreSQL render the expected allowlist and legacy expressions for a
// currency column of the given type.
async function renderExpected(
  db: DatabaseClient,
  columnType: string,
): Promise<{ allowlist: string; legacy: string }> {
  const tmp = `cocalc_currency_render_${uuid().replace(/-/g, "")}`;
  // columnType comes from format_type() of the real column.
  await db.query(`CREATE TEMP TABLE ${tmp} (currency ${columnType})`);
  try {
    await db.query(
      `ALTER TABLE pg_temp.${tmp}
         ADD CONSTRAINT allowlist CHECK (${COMMERCIAL_CURRENCY_CHECK_EXPRESSION}),
         ADD CONSTRAINT legacy CHECK (${LEGACY_CHECK_EXPRESSION})`,
    );
    const { rows } = await db.query<{ conname: string; expr: string }>(
      `SELECT conname::text AS conname, pg_get_expr(conbin, conrelid) AS expr
         FROM pg_constraint
        WHERE conrelid = $1::regclass AND contype = 'c'`,
      [`pg_temp.${tmp}`],
    );
    const byName = Object.fromEntries(rows.map((r) => [r.conname, r.expr]));
    if (!byName.allowlist || !byName.legacy) {
      throw new Error("failed to render expected commercial currency checks");
    }
    return { allowlist: byName.allowlist, legacy: byName.legacy };
  } finally {
    try {
      await db.query(`DROP TABLE IF EXISTS pg_temp.${tmp}`);
    } catch {
      // In an aborted transaction the drop fails; the rollback removes the
      // temp table anyway, and the original error is the one that matters.
    }
  }
}

async function tableState(
  db: DatabaseClient,
  table: CommercialCurrencyTable,
): Promise<TableState> {
  const allowlistName = commercialCurrencyConstraintName(table);
  const legacyName = legacyCommercialCurrencyConstraintName(table);
  const state: TableState = {
    table,
    table_exists: false,
    allowlist_exists: false,
    allowlist_validated: false,
    legacy_names: [],
    conflicts: [],
  };

  const { rows: column } = await db.query<{
    table_exists: boolean;
    column_type: string | null;
  }>(
    `SELECT to_regclass($1) IS NOT NULL AS table_exists,
            (SELECT format_type(atttypid, atttypmod)
               FROM pg_attribute
              WHERE attrelid = to_regclass($1) AND attname = 'currency'
                AND NOT attisdropped) AS column_type`,
    [table],
  );
  if (!column[0]?.table_exists) {
    return state;
  }
  state.table_exists = true;
  const columnType = column[0].column_type;
  if (columnType == null) {
    state.conflicts.push(`table ${table} has no currency column`);
    return state;
  }

  const { rows: constraints } = await db.query<ExistingConstraint>(
    `SELECT conname::text AS conname, contype::text AS contype, convalidated,
            pg_get_expr(conbin, conrelid) AS expr,
            pg_get_constraintdef(oid) AS def
       FROM pg_constraint
      WHERE conrelid = to_regclass($1)
      ORDER BY conname`,
    [table],
  );
  const expected = await renderExpected(db, columnType);

  for (const c of constraints) {
    const isCheck = c.contype === "c";
    if (c.conname === allowlistName) {
      if (isCheck && c.expr === expected.allowlist) {
        state.allowlist_exists = true;
        state.allowlist_validated = c.convalidated;
      } else {
        state.conflicts.push(
          `${table}.${c.conname} has unexpected definition ${JSON.stringify(c.def)} (expected CHECK (${expected.allowlist}))`,
        );
      }
    } else if (isCheck && c.expr === expected.legacy) {
      state.legacy_names.push(c.conname);
    } else if (c.conname === legacyName) {
      state.conflicts.push(
        `${table}.${c.conname} has unexpected definition ${JSON.stringify(c.def)} (expected CHECK (${expected.legacy}))`,
      );
    }
  }
  return state;
}

function needsSync(state: TableState): boolean {
  return (
    state.table_exists &&
    (state.conflicts.length > 0 ||
      !state.allowlist_exists ||
      !state.allowlist_validated ||
      state.legacy_names.length > 0)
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

  const dropped: string[] = [];
  await db.query("BEGIN");
  try {
    await db.query("SET LOCAL lock_timeout='5s'");
    await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
      MIGRATION_LOCK_KEY,
    ]);
    // Re-read under the lock: another process may have just migrated.
    const states = await allStates(db);
    // Refuse before touching any table if a reserved name carries an
    // unexpected definition.
    const conflicts = states.flatMap((state) => state.conflicts);
    if (conflicts.length > 0) {
      throw new Error(
        `refusing commercial currency migration, resolve manually: ${conflicts.join("; ")}`,
      );
    }
    for (const state of states) {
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
      // The legacy checks only allowed USD. Remove them only after the
      // replacement allowlist has been validated.
      for (const legacy of state.legacy_names) {
        await db.query(
          `ALTER TABLE ${table} DROP CONSTRAINT IF EXISTS ${quoteIdent(legacy)}`,
        );
        dropped.push(`${table}.${legacy}`);
      }
    }
    await db.query("COMMIT");
  } catch (err) {
    await db.query("ROLLBACK");
    throw err;
  }
  for (const name of dropped) {
    log.info(`dropped legacy USD-only currency check ${name}`);
  }
}

export async function commercialCurrencySchemaNeedsSync(
  db: DatabaseClient,
): Promise<boolean> {
  return (await allStates(db)).some(needsSync);
}
