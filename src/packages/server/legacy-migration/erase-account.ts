/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/*
Erase a legacy cocalc.com account's personal data from the imported legacy
migration dataset (seed-global; the seed bay is authoritative).

What erasure does, in one transaction:
- nulls the personal fields of the legacy_migration_accounts row (email,
  names, last activity) and replaces its metadata with an erasure tombstone;
- deletes the account's raw dump records (purchases, subscriptions, Stripe
  subscriptions, and site licenses only it purchased and manages);
- keeps, in the tombstone, only what a payment record needs: the legacy
  account id, the Stripe customer id, and the ids, times and amounts of the
  deleted payment records (no names or email addresses);
- with force, also strips email addresses from the metadata of links to
  cocalc.ai accounts (the links and financial claims themselves are kept:
  they are the cocalc.ai account's migration history).

It refuses when the account owns or shares legacy projects, or manages a site
license with other managers (shared data needs a separate decision), and,
unless forced, when the account is linked to a cocalc.ai account.

The dump importer skips erased accounts and their records, so re-importing
the dump does not restore them (see isErasedLegacyAccountSql).

Copies outside this database (the original dump files, database backups)
are not touched; operators handle those.
*/

import getLogger from "@cocalc/backend/logger";
import getPool, { getTransactionClient } from "@cocalc/database/pool";
import type {
  LegacyMigrationAdminEraseLegacyAccountOptions,
  LegacyMigrationAdminEraseLegacyAccountResponse,
} from "@cocalc/conat/hub/api/legacy-migration";
import { isValidUUID } from "@cocalc/util/misc";

const logger = getLogger("server:legacy-migration:erase-account");

// Raw dump record fields kept in the tombstone as the payment record; none
// of them is a name or an email address.
const PAYMENT_RECORD_FIELDS = [
  "id",
  "subscription_id",
  "invoice_id",
  "stripe_customer_id",
  "time",
  "created",
  "cost",
  "currency",
  "service",
  "status",
  "interval",
  "current_period_start",
  "current_period_end",
] as const;

const PAYMENT_RAW_SOURCES = new Set([
  "purchases",
  "subscriptions",
  "stripe_subscriptions",
]);

// An erased account's tombstone lives in its metadata under this key.
export const ERASED_METADATA_KEY = "erased";

// SQL true for a legacy_migration_accounts row (alias given) that was erased.
export function isErasedLegacyAccountSql(alias: string): string {
  return `(${alias}.metadata ? '${ERASED_METADATA_KEY}')`;
}

// SQL true unless the raw dump record with this payload (a jsonb SQL
// expression) belongs to an erased account. The dump importer uses it so a
// re-import does not restore an erased account's records.
export function notErasedRawRecordSql(payload: string): string {
  return `NOT EXISTS (
    SELECT 1 FROM legacy_migration_accounts erased
     WHERE ${isErasedLegacyAccountSql("erased")}
       AND (erased.legacy_account_id IN (
              ${payload}->>'legacy_account_id',
              ${payload}#>>'{info,purchased,account_id}')
            OR erased.stripe_customer_id = ${payload}->>'stripe_customer_id'
            OR COALESCE(${payload}->'managers', '[]'::jsonb)
                 ? erased.legacy_account_id)
  )`;
}

function requiredText(value: unknown, name: string): string {
  const text = `${value ?? ""}`.trim();
  if (!text) throw new Error(`${name} is required`);
  return text;
}

function optionalText(value: unknown): string | null {
  const text = `${value ?? ""}`.trim();
  return text ? text.slice(0, 500) : null;
}

function paymentRecord(
  source: string,
  payload: Record<string, unknown>,
): Record<string, unknown> {
  const record: Record<string, unknown> = { source };
  for (const field of PAYMENT_RECORD_FIELDS) {
    const value = payload?.[field];
    if (value != null && value !== "") record[field] = value;
  }
  return record;
}

// The account's raw dump records: payment rows by account id, Stripe
// subscriptions by Stripe customer id (or the account email), and site
// licenses it purchased or manages.
const RAW_RECORDS_SQL = `
  SELECT source, legacy_id, payload
    FROM legacy_migration_raw_records
   WHERE (source IN ('purchases', 'subscriptions')
          AND payload->>'legacy_account_id' = $1)
      OR (source = 'stripe_subscriptions'
          AND (($2::text IS NOT NULL AND payload->>'stripe_customer_id' = $2)
               OR ($3::text IS NOT NULL
                   AND lower(payload->>'customer_email') = lower($3))))
      OR (source = 'site_licenses'
          AND (payload#>>'{info,purchased,account_id}' = $1
               OR COALESCE(payload->'managers', '[]'::jsonb) ? $1))
   ORDER BY source, legacy_id
`;

export async function adminEraseLegacyAccount({
  account_id,
  legacy_account_id,
  reason,
  support_reference,
  force_linked,
  commit,
}: LegacyMigrationAdminEraseLegacyAccountOptions): Promise<LegacyMigrationAdminEraseLegacyAccountResponse> {
  const actorAccountId = `${account_id ?? ""}`.trim();
  if (!isValidUUID(actorAccountId)) {
    throw new Error("account_id must be a valid admin account id");
  }
  const legacyAccountId = requiredText(legacy_account_id, "legacy_account_id");
  const auditReason = requiredText(reason, "reason").slice(0, 4000);
  const supportReference = optionalText(support_reference);
  const rawRecordsExist =
    (
      await getPool().query<{ table: string | null }>(
        "SELECT to_regclass('legacy_migration_raw_records')::text AS table",
      )
    ).rows[0]?.table != null;

  const client = await getTransactionClient();
  try {
    const { rows } = await client.query<{
      email_address: string | null;
      stripe_customer_id: string | null;
      metadata: Record<string, any> | null;
    }>(
      `SELECT email_address, stripe_customer_id, metadata
         FROM legacy_migration_accounts
        WHERE legacy_account_id=$1
        FOR UPDATE`,
      [legacyAccountId],
    );
    const account = rows[0];
    if (account == null) {
      throw new Error(`legacy account ${legacyAccountId} not found`);
    }
    const tombstone = account.metadata?.[ERASED_METADATA_KEY];
    if (tombstone != null) {
      await client.query("ROLLBACK");
      return {
        legacy_account_id: legacyAccountId,
        status: "already-erased",
        erased_at: tombstone.erased_at ?? null,
        committed: false,
        refusals: [],
        linked_accounts: 0,
        raw_records: {},
      };
    }

    const links = await client.query<{ account_id: string }>(
      `SELECT account_id FROM legacy_migration_account_links
        WHERE legacy_account_id=$1`,
      [legacyAccountId],
    );
    const projects = await client.query<{ owned: number; shared: number }>(
      `SELECT
         COUNT(*) FILTER (WHERE owner_legacy_account_id=$1)::int AS owned,
         COUNT(*) FILTER (WHERE owner_legacy_account_id IS DISTINCT FROM $1
           AND COALESCE(legacy_users, '{}'::jsonb) ? $1)::int AS shared
         FROM legacy_migration_projects
        WHERE owner_legacy_account_id=$1
           OR COALESCE(legacy_users, '{}'::jsonb) ? $1`,
      [legacyAccountId],
    );
    const raw = rawRecordsExist
      ? (
          await client.query<{
            source: string;
            legacy_id: string;
            payload: Record<string, any>;
          }>(RAW_RECORDS_SQL, [
            legacyAccountId,
            account.stripe_customer_id,
            account.email_address,
          ])
        ).rows
      : [];

    const refusals: string[] = [];
    const { owned = 0, shared = 0 } = projects.rows[0] ?? {};
    if (owned > 0 || shared > 0) {
      refusals.push(
        `the account owns ${owned} and shares ${shared} legacy projects; projects need a separate decision`,
      );
    }
    const sharedLicenses = raw.filter(
      ({ source, payload }) =>
        source === "site_licenses" &&
        (Array.isArray(payload?.managers) ? payload.managers : []).some(
          (manager: unknown) => `${manager}` !== legacyAccountId,
        ),
    );
    if (sharedLicenses.length > 0) {
      refusals.push(
        `the account is on ${sharedLicenses.length} site licenses with other managers`,
      );
    }
    if (links.rows.length > 0 && !force_linked) {
      refusals.push(
        `the account is linked to ${links.rows.length} cocalc.ai accounts; pass force_linked to erase anyway`,
      );
    }

    const rawCounts: Record<string, number> = {};
    for (const { source } of raw) {
      rawCounts[source] = (rawCounts[source] ?? 0) + 1;
    }
    const result: LegacyMigrationAdminEraseLegacyAccountResponse = {
      legacy_account_id: legacyAccountId,
      status: refusals.length > 0 ? "refused" : "erasable",
      erased_at: null,
      committed: false,
      refusals,
      linked_accounts: links.rows.length,
      raw_records: rawCounts,
    };
    if (refusals.length > 0 || !commit) {
      await client.query("ROLLBACK");
      return result;
    }

    const erasedAt = new Date().toISOString();
    const paymentRecords = raw
      .filter(({ source }) => PAYMENT_RAW_SOURCES.has(source))
      .map(({ source, payload }) => paymentRecord(source, payload));
    const erasure = {
      erased_at: erasedAt,
      actor_account_id: actorAccountId,
      reason: auditReason,
      support_reference: supportReference,
      raw_records_deleted: rawCounts,
      linked_accounts: links.rows.length,
      forced_linked: links.rows.length > 0,
      payment_record: {
        stripe_customer_id: account.stripe_customer_id,
        records: paymentRecords,
      },
    };
    await client.query(
      `UPDATE legacy_migration_accounts SET
         email_address=NULL,
         email_address_verified=NULL,
         first_name=NULL,
         last_name=NULL,
         display_name=NULL,
         last_active=NULL,
         metadata=jsonb_build_object($2::text, $3::jsonb),
         updated=NOW()
       WHERE legacy_account_id=$1`,
      [legacyAccountId, ERASED_METADATA_KEY, JSON.stringify(erasure)],
    );
    for (const { source, legacy_id } of raw) {
      await client.query(
        `DELETE FROM legacy_migration_raw_records
          WHERE source=$1 AND legacy_id=$2`,
        [source, legacy_id],
      );
    }
    if (links.rows.length > 0) {
      // Keep the links (the cocalc.ai account's migration history), without
      // the email addresses matching recorded.
      await client.query(
        `UPDATE legacy_migration_account_links SET
           metadata=COALESCE((
             SELECT jsonb_object_agg(key, value)
               FROM jsonb_each(COALESCE(metadata, '{}'::jsonb))
              WHERE key NOT ILIKE '%email%'
           ), '{}'::jsonb),
           updated=NOW()
         WHERE legacy_account_id=$1`,
        [legacyAccountId],
      );
    }
    await client.query("COMMIT");
    logger.info("erased legacy account", {
      legacy_account_id: legacyAccountId,
      actor_account_id: actorAccountId,
      raw_records: rawCounts,
      linked_accounts: links.rows.length,
    });
    return {
      ...result,
      status: "erased",
      erased_at: erasedAt,
      committed: true,
    };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
