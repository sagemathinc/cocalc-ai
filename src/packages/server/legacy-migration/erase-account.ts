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
- deletes the raw dump records that unambiguously belong to the account
  (see ownership below) and lists them in the tombstone, so no importer
  restores them;
- keeps, in the tombstone, only what a payment record needs: the legacy
  account id, the Stripe customer id, and scalar ids, times and amounts of
  the deleted payment records (no names, no email addresses);
- reduces the metadata of the account's links to cocalc.ai accounts, of all
  their link events (unlinked ones included) and of its financial claims to
  an allowlist of non-personal fields, and redacts the free-text reasons of
  those events. The rows themselves stay: they are the cocalc.ai account's
  migration and accounting history.

Ownership. A raw record is deleted only if it is the account's beyond doubt:
purchases and subscriptions by legacy_account_id; a Stripe subscription by
its account_id metadata, or by the account's Stripe customer id when that
metadata is absent; a site license only if the account purchased it and is
its only manager. A record that matches the account some other way (an email
address only, another account's metadata or customer id, another purchaser
or manager) is a conflict: erasure is refused and the record is listed.

Erasure is also refused when the account owns or shares legacy projects,
and, unless force_linked, when it is linked to a cocalc.ai account.

Concurrency. Every writer of legacy rows tied to an account (the importers,
email links, admin links, financial claims) runs under
withLegacyMigrationWriterLock (a shared advisory lock); erasure takes the
same lock exclusively before it reads anything. So a writer that started
before an erasure commits first and its rows are erased, and one that starts
after sees the tombstone and skips the account.

Erasing an already erased account sweeps again: it deletes any of its records
that reappeared and reduces its metadata again.

Copies outside this database (the original dump files, database backups)
are not touched; operators handle those.
*/

import getLogger from "@cocalc/backend/logger";
import getPool, {
  getTransactionClient,
  type PoolClient,
} from "@cocalc/database/pool";
import type {
  LegacyMigrationAdminEraseLegacyAccountOptions,
  LegacyMigrationAdminEraseLegacyAccountResponse,
} from "@cocalc/conat/hub/api/legacy-migration";
import { isValidUUID } from "@cocalc/util/misc";

const logger = getLogger("server:legacy-migration:erase-account");

// Shared by legacy migration writers, exclusive for an erasure.
const LEGACY_MIGRATION_WRITER_LOCK = 7_031_946_211;

// An erased account's tombstone lives in its metadata under this key.
export const ERASED_METADATA_KEY = "erased";

// Raw dump record fields kept in the tombstone's payment record (scalars).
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

// Non-personal metadata keys that may remain after erasure.
const LINK_METADATA_FIELDS = ["match_method", "created_by"];
const LINK_EVENT_METADATA_FIELDS = [
  ...LINK_METADATA_FIELDS,
  "limit",
  "returned",
];
const CLAIM_METADATA_FIELDS = [
  "balance",
  "balance_credit_amount",
  "entitlement_credit_amount",
  "unvalued_active_site_license_count",
  "active_subscription_annualized",
  "active_subscription_count",
  "suggested_membership_interval",
];
const REDACTED_REASON = "[redacted at legacy account erasure]";

// Run fn in a transaction holding the shared legacy migration writer lock.
export async function withLegacyMigrationWriterLock<T>(
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await getTransactionClient();
  try {
    await lockLegacyMigrationWriter(client);
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

// Take the shared writer lock in an open transaction.
export async function lockLegacyMigrationWriter(
  client: PoolClient,
): Promise<void> {
  await client.query("SELECT pg_advisory_xact_lock_shared($1)", [
    LEGACY_MIGRATION_WRITER_LOCK,
  ]);
}

// SQL true for a legacy_migration_accounts row (alias given) that was erased.
export function isErasedLegacyAccountSql(alias: string): string {
  return `(${alias}.metadata ? '${ERASED_METADATA_KEY}')`;
}

// SQL true for a legacy account id (SQL expression) that was erased.
export function isErasedLegacyAccountIdSql(legacyAccountId: string): string {
  return `EXISTS (
    SELECT 1 FROM legacy_migration_accounts erased_id
     WHERE erased_id.legacy_account_id = ${legacyAccountId}
       AND ${isErasedLegacyAccountSql("erased_id")}
  )`;
}

// SQL true unless the raw dump record (source, legacy_id and payload SQL
// expressions) belongs to an erased account: it was deleted by an erasure,
// or it names an erased account. Every importer uses it, so re-importing
// does not restore an erased account's records.
export function notErasedRawRecordSql({
  source,
  legacyId,
  payload,
}: {
  source: string;
  legacyId: string;
  payload: string;
}): string {
  return `NOT EXISTS (
    SELECT 1 FROM legacy_migration_accounts erased
     WHERE ${isErasedLegacyAccountSql("erased")}
       AND (
         COALESCE(erased.metadata->'${ERASED_METADATA_KEY}'->'deleted_raw_records', '[]'::jsonb)
           @> jsonb_build_array(jsonb_build_object('source', ${source}, 'legacy_id', ${legacyId}))
         OR erased.legacy_account_id IN (
              ${payload}->>'legacy_account_id',
              ${payload}->>'account_id_metadata',
              ${payload}#>>'{info,purchased,account_id}')
         OR erased.stripe_customer_id = ${payload}->>'stripe_customer_id'
         OR COALESCE(${payload}->'managers', '[]'::jsonb) ? erased.legacy_account_id
       )
  )`;
}

function requiredText(value: unknown, name: string): string {
  const text = `${value ?? ""}`.trim();
  if (!text) throw new Error(`${name} is required`);
  return text;
}

// The erasure's own reason and reference are kept forever: no personal data.
function auditText(value: unknown, name: string, max: number): string | null {
  const text = `${value ?? ""}`.trim();
  if (!text) return null;
  if (text.length > max) {
    throw new Error(`${name} must be at most ${max} characters`);
  }
  if (/\S+@\S+/.test(text)) {
    throw new Error(
      `${name} must not contain an email address (it is kept with the erasure record)`,
    );
  }
  return text;
}

function literalBoolean(value: unknown, name: string): boolean {
  if (value === undefined || value === null || value === false) return false;
  if (value === true) return true;
  throw new Error(`${name} must be a boolean`);
}

function scalar(value: unknown): string | number | boolean | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "boolean") return value;
  if (typeof value === "string" && value !== "" && !value.includes("@")) {
    return value.slice(0, 200);
  }
  return undefined;
}

function paymentRecord(
  source: string,
  payload: Record<string, unknown>,
): Record<string, unknown> {
  const record: Record<string, unknown> = { source };
  for (const field of PAYMENT_RECORD_FIELDS) {
    const value = scalar(payload?.[field]);
    if (value !== undefined) record[field] = value;
  }
  return record;
}

// SQL rebuilding a jsonb object (SQL expression) from allowlisted scalar keys.
function allowlistedSql(expr: string, fields: string[]): string {
  return `COALESCE((
    SELECT jsonb_object_agg(key, value)
      FROM jsonb_each(CASE WHEN jsonb_typeof(${expr}) = 'object'
                           THEN ${expr} ELSE '{}'::jsonb END)
     WHERE key = ANY(ARRAY[${fields.map((f) => `'${f}'`).join(",")}]::text[])
       AND jsonb_typeof(value) IN ('string', 'number', 'boolean')
  ), '{}'::jsonb)`;
}

type RawRecord = {
  source: string;
  legacy_id: string;
  payload: Record<string, any>;
};

// The account's candidate raw records: everything that names it, its Stripe
// customer id or its email address.
const RAW_CANDIDATES_SQL = `
  SELECT source, legacy_id, payload
    FROM legacy_migration_raw_records
   WHERE (source IN ('purchases', 'subscriptions')
          AND payload->>'legacy_account_id' = $1)
      OR (source = 'stripe_subscriptions'
          AND (payload->>'account_id_metadata' = $1
               OR ($2::text IS NOT NULL AND payload->>'stripe_customer_id' = $2)
               OR ($3::text IS NOT NULL
                   AND lower(payload->>'customer_email') = lower($3))))
      OR (source = 'site_licenses'
          AND (payload#>>'{info,purchased,account_id}' = $1
               OR COALESCE(payload->'managers', '[]'::jsonb) ? $1))
   ORDER BY source, legacy_id
`;

function blank(value: unknown): boolean {
  return value == null || `${value}`.trim() === "";
}

// Is the record the account's beyond doubt? If not, it is a conflict.
function ownedBy(
  record: RawRecord,
  legacyAccountId: string,
  stripeCustomerId: string | null,
): boolean {
  const { source, payload } = record;
  if (source === "purchases" || source === "subscriptions") {
    return payload?.legacy_account_id === legacyAccountId;
  }
  if (source === "stripe_subscriptions") {
    const metadataAccount = payload?.account_id_metadata;
    if (!blank(metadataAccount)) {
      return (
        metadataAccount === legacyAccountId &&
        (blank(payload?.stripe_customer_id) ||
          stripeCustomerId == null ||
          payload.stripe_customer_id === stripeCustomerId)
      );
    }
    return (
      stripeCustomerId != null &&
      payload?.stripe_customer_id === stripeCustomerId
    );
  }
  if (source === "site_licenses") {
    const purchaser = payload?.info?.purchased?.account_id;
    const managers: unknown[] = Array.isArray(payload?.managers)
      ? payload.managers
      : [];
    return (
      (blank(purchaser) || purchaser === legacyAccountId) &&
      managers.every((manager) => `${manager}` === legacyAccountId) &&
      (purchaser === legacyAccountId ||
        managers.some((manager) => `${manager}` === legacyAccountId))
    );
  }
  return false;
}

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
  const auditReason = auditText(requiredText(reason, "reason"), "reason", 500)!;
  const supportReference = auditText(
    support_reference,
    "support_reference",
    200,
  );
  const forceLinked = literalBoolean(force_linked, "force_linked");
  const doCommit = literalBoolean(commit, "commit");
  const rawRecordsExist =
    (
      await getPool().query<{ table: string | null }>(
        "SELECT to_regclass('legacy_migration_raw_records')::text AS table",
      )
    ).rows[0]?.table != null;

  const client = await getTransactionClient();
  try {
    // Wait for writers already running; later ones see this erasure.
    await client.query("SELECT pg_advisory_xact_lock($1)", [
      LEGACY_MIGRATION_WRITER_LOCK,
    ]);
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
    const previous = account.metadata?.[ERASED_METADATA_KEY] ?? null;
    const previouslyDeleted: { source: string; legacy_id: string }[] =
      Array.isArray(previous?.deleted_raw_records)
        ? previous.deleted_raw_records
        : [];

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
    const candidates: RawRecord[] = [];
    if (rawRecordsExist) {
      candidates.push(
        ...(
          await client.query<RawRecord>(RAW_CANDIDATES_SQL, [
            legacyAccountId,
            account.stripe_customer_id,
            account.email_address,
          ])
        ).rows,
      );
      if (previouslyDeleted.length > 0) {
        // records an earlier erasure deleted that reappeared
        const again = await client.query<RawRecord>(
          `SELECT source, legacy_id, payload
             FROM legacy_migration_raw_records
            WHERE EXISTS (
                    SELECT 1 FROM jsonb_array_elements($1::jsonb) d
                     WHERE d->>'source' = source
                       AND d->>'legacy_id' = legacy_id)`,
          [JSON.stringify(previouslyDeleted)],
        );
        for (const row of again.rows) {
          if (
            !candidates.some(
              (c) => c.source === row.source && c.legacy_id === row.legacy_id,
            )
          ) {
            candidates.push(row);
          }
        }
      }
    }
    const wasDeleted = (record: RawRecord) =>
      previouslyDeleted.some(
        (d) => d.source === record.source && d.legacy_id === record.legacy_id,
      );
    const owned = candidates.filter(
      (record) =>
        wasDeleted(record) ||
        ownedBy(record, legacyAccountId, account.stripe_customer_id),
    );
    const conflicts = candidates.filter((record) => !owned.includes(record));

    const refusals: string[] = [];
    const { owned: ownedProjects = 0, shared: sharedProjects = 0 } =
      projects.rows[0] ?? {};
    if (ownedProjects > 0 || sharedProjects > 0) {
      refusals.push(
        `the account owns ${ownedProjects} and shares ${sharedProjects} legacy projects; projects need a separate decision`,
      );
    }
    if (conflicts.length > 0) {
      refusals.push(
        `${conflicts.length} raw records match the account ambiguously (another account's id, customer id, purchaser or manager, or only an email address): ${conflicts
          .map(({ source, legacy_id }) => `${source}:${legacy_id}`)
          .join(", ")}`,
      );
    }
    if (links.rows.length > 0 && !forceLinked && previous == null) {
      refusals.push(
        `the account is linked to ${links.rows.length} cocalc.ai accounts; pass force_linked to erase anyway`,
      );
    }

    const rawCounts: Record<string, number> = {};
    for (const { source } of owned) {
      rawCounts[source] = (rawCounts[source] ?? 0) + 1;
    }
    const status =
      refusals.length > 0
        ? "refused"
        : previous != null
          ? "already-erased"
          : "erasable";
    const result: LegacyMigrationAdminEraseLegacyAccountResponse = {
      legacy_account_id: legacyAccountId,
      status,
      erased_at: previous?.erased_at ?? null,
      committed: false,
      refusals,
      linked_accounts: links.rows.length,
      raw_records: rawCounts,
    };
    if (refusals.length > 0 || !doCommit) {
      await client.query("ROLLBACK");
      return result;
    }

    const erasedAt = previous?.erased_at ?? new Date().toISOString();
    const deleted = [
      ...previouslyDeleted,
      ...owned
        .filter((record) => !wasDeleted(record))
        .map(({ source, legacy_id }) => ({ source, legacy_id })),
    ];
    const paymentRecords = [
      ...(Array.isArray(previous?.payment_record?.records)
        ? previous.payment_record.records
        : []),
      ...owned
        .filter(
          (record) =>
            !wasDeleted(record) && PAYMENT_RAW_SOURCES.has(record.source),
        )
        .map(({ source, payload }) => paymentRecord(source, payload)),
    ];
    const erasure = {
      erased_at: erasedAt,
      actor_account_id: previous?.actor_account_id ?? actorAccountId,
      reason: previous?.reason ?? auditReason,
      support_reference: previous?.support_reference ?? supportReference,
      ...(previous != null
        ? {
            swept_again_at: new Date().toISOString(),
            swept_again_by: actorAccountId,
          }
        : {}),
      deleted_raw_records: deleted,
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
    for (const { source, legacy_id } of owned) {
      await client.query(
        `DELETE FROM legacy_migration_raw_records
          WHERE source=$1 AND legacy_id=$2`,
        [source, legacy_id],
      );
    }
    // Links, link events (unlinked histories included) and financial claims
    // keep only non-personal fields.
    await client.query(
      `UPDATE legacy_migration_account_links SET
         metadata=${allowlistedSql("metadata", LINK_METADATA_FIELDS)},
         updated=NOW()
       WHERE legacy_account_id=$1`,
      [legacyAccountId],
    );
    await client.query(
      `UPDATE legacy_migration_account_link_events SET
         metadata=${allowlistedSql("metadata", LINK_EVENT_METADATA_FIELDS)}
           || CASE WHEN jsonb_typeof(metadata->'previous_metadata') = 'object'
                   THEN jsonb_build_object('previous_metadata',
                          ${allowlistedSql("metadata->'previous_metadata'", LINK_METADATA_FIELDS)})
                   ELSE '{}'::jsonb END,
         reason=$2,
         support_reference=NULL
       WHERE legacy_account_id=$1`,
      [legacyAccountId, REDACTED_REASON],
    );
    await client.query(
      `UPDATE legacy_migration_financial_claims SET
         metadata=${allowlistedSql("metadata", CLAIM_METADATA_FIELDS)},
         updated=NOW()
       WHERE legacy_account_id=$1`,
      [legacyAccountId],
    );
    await client.query("COMMIT");
    logger.info("erased legacy account", {
      legacy_account_id: legacyAccountId,
      actor_account_id: actorAccountId,
      raw_records: rawCounts,
      linked_accounts: links.rows.length,
      again: previous != null,
    });
    return {
      ...result,
      status: previous != null ? "already-erased" : "erased",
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
