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

Ownership. A raw record is deleted only if it is the account's beyond doubt,
with positive evidence and no contradiction: purchases and subscriptions by
legacy_account_id; a Stripe subscription by its account_id metadata or the
account's own (unshared) Stripe customer id, with no other account's
metadata, customer id or email address (Gmail addresses compared in
canonical form); a site license only if the account purchased it and no one
else manages it. Every other match, including an email-only one or missing
or malformed evidence, is a conflict: erasure is refused and the record is
listed. A record an earlier erasure deleted is only a candidate when it
reappears: it is deleted again only if it passes the same test.

The tombstone keeps, besides the payment record, the deleted (source,
legacy_id) pairs, so no importer restores them. It also keeps an HMAC-SHA256
of the canonical email address (email_key, with the id of the master key it
was computed with). This is retained pseudonymous data, kept only so the
importers can quarantine later records that name that address and are
attributed to no live account. Its key is derived from the site master key
(purpose legacy-erasure-email:v1), which is held outside the database. The
keyring must still hold every key id a tombstone names: otherwise erasure
and every import of a record with a supported address fail closed (checked
under the lock, on the same transaction; an erasure checks only when it
needs a key: a fresh one of an account with a supported address, or a
re-sweep with a candidate that has one). Without a master key an erasure is
refused, as is an import of a record with a supported address; records with
no or an unsupported address need no key. When a record's address can no
longer be compared (an erased account without a key), the record is a
conflict. Unsupported addresses (anything but printable ASCII with one @)
are never trimmed or folded by the importers: while any account is erased
they are held back, and an account with one is refused. Gap: rows imported
before this change may already hold a folded address (a Kelvin sign stored
as "k"), which can't be recovered; and existing email-only rows with an
unsupported address are not candidates, so erasure neither finds nor
reports them. An import skips a record that matches an erased address unless it is
positively attributed to a live account (a live account's id in its metadata,
or a live account's customer id); unknown or missing attribution is
quarantined. Every quarantined record, and every skipped record that also
names a live account, is reported for review. Gap: once the address is
erased, a repeat erasure cannot find a record that names only that address
under a new id (it no longer knows the address); the importers' quarantine is
what keeps such records out, and it fails closed without the key.

Concurrency. Every writer of legacy rows tied to an account (both importers'
account, project and raw-record upserts, email links including the bulk
linker, admin link and unlink, financial claims) runs under
withLegacyMigrationWriterLock (a shared advisory lock); erasure takes the
same lock exclusively before it reads anything. So a writer that started
before an erasure commits first and its rows are erased, and one that starts
after sees the tombstone and skips the account.

Legacy writers that run without the lock, and why that is safe:
- upsertProjectNames, upsertArtifacts (import-dump.ts): they write only a
  project's name or artifact fields, keyed by project id; no owner, users
  or other account fields.
- finishFinancialClaim: it runs on applyFinancialMigration's client, which
  holds the lock; it sets a claim's status, purchase and subscription ids and
  membership choice, never metadata.
- adminListLinkedLegacyProjects: its link event's metadata is only
  {limit, returned}.
- project imports, restore retries and remediation (project_imports*,
  recordImportAccount, requeueSkippedRestoresWithArtifacts), and
  adminReplayPublicPaths: they work on legacy projects and store ids,
  roles and statuses, never names or email addresses. An erased account
  had no legacy projects (erasure refuses otherwise), and the project
  importer never adds one back, so none of them reaches it.

Erasing an already erased account sweeps again: it deletes any of its records
that reappeared and still pass the ownership test, refuses on any that now
contradict it, and reduces its metadata again.

Copies outside this database (the original dump files, database backups)
are not touched; operators handle those.
*/

import { createHmac } from "node:crypto";
import { secrets } from "@cocalc/backend/data";
import {
  deriveSiteMasterKeyring,
  readExistingSiteMasterKeyring,
} from "@cocalc/util/master-key-lifecycle";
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
export const LEGACY_MIGRATION_WRITER_LOCK = 7_031_946_211;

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

// SQL for a project's legacy_users object (jsonb SQL expression) without
// erased accounts, so an import never adds one back to a project.
export function withoutErasedLegacyUsersSql(legacyUsers: string): string {
  return `(COALESCE(${legacyUsers}, '{}'::jsonb) - COALESCE(ARRAY(
    SELECT erased_user.legacy_account_id
      FROM legacy_migration_accounts erased_user
     WHERE ${isErasedLegacyAccountSql("erased_user")}
       AND COALESCE(${legacyUsers}, '{}'::jsonb) ? erased_user.legacy_account_id
  ), '{}'::text[]))`;
}

// SQL true when an erased account's (alias) email key matches the record's
// email keys and the record is not positively attributed to a live account
// (by a live account's id in its metadata, or a live account's customer id):
// such a record is quarantined. Unknown or missing attribution is
// quarantined too (and reported for review).
function emailKeyMatchSql({
  payload,
  emailKeys,
  erased,
}: {
  payload: string;
  emailKeys: string;
  erased: string;
}): string {
  return `${erased}.metadata->'${ERASED_METADATA_KEY}'->>'email_key' = ANY(${emailKeys})
    AND NOT ${liveAttributionSql(payload)}`;
}

// A well-formed Stripe customer id.
const STRIPE_CUSTOMER_ID = /^cus_[A-Za-z0-9]+$/;
const STRIPE_CUSTOMER_ID_SQL = "^cus_[A-Za-z0-9]+$";

// SQL: a payload field's text only when it is a JSON string (->> would also
// turn the number 7 into "7", or an object into its JSON text).
function jsonStringSql(payload: string, field: string): string {
  return `(CASE WHEN jsonb_typeof(${payload}->'${field}') = 'string'
    THEN ${payload}->>'${field}' END)`;
}

// SQL true when the record names a live (not erased) legacy account by id
// in its Stripe metadata or by Stripe customer id. Only JSON strings count:
// the live exception lets a record with an erased address in.
function liveAttributionSql(payload: string): string {
  return `EXISTS (
    SELECT 1 FROM legacy_migration_accounts live
     WHERE NOT ${isErasedLegacyAccountSql("live")}
       AND (live.legacy_account_id = ${jsonStringSql(payload, "account_id_metadata")}
            -- the live account's stored id must be well-formed too: an
            -- older import stored the number 123 as "123"
            OR (live.stripe_customer_id COLLATE "C" ~ '${STRIPE_CUSTOMER_ID_SQL}'
                AND live.stripe_customer_id = ${jsonStringSql(payload, "stripe_customer_id")}))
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
  emailKeys,
}: {
  source: string;
  legacyId: string;
  payload: string;
  // text[] SQL expression: the record's email keys (legacyErasureEmailKeys)
  emailKeys?: string;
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
         ${
           emailKeys == null
             ? ""
             : `OR (${emailKeyMatchSql({ payload, emailKeys, erased: "erased" })})`
         }
       )
  )`;
}

// Records an import skips that need review, not silent loss: those that
// also name a live account, and those quarantined by an erased address only. input is
// the importer's JSON array of {source, legacy_id, payload, email_keys}.
export async function legacyErasureImportConflicts(
  client: PoolClient,
  input: unknown[],
): Promise<string[]> {
  const { admitted, held } = await classifyLegacyErasureImportConflicts(
    client,
    input,
  );
  return [...admitted, ...held].sort();
}

// The same, split into the records the import writes anyway (a live account
// is named) and those it holds back.
async function classifyLegacyErasureImportConflicts(
  client: PoolClient,
  input: unknown[],
): Promise<{ admitted: string[]; held: string[] }> {
  const { rows } = await client.query<{ id: string; admitted: boolean }>(
    `WITH input AS (
       SELECT * FROM jsonb_to_recordset($1::jsonb) AS x(
         source TEXT, legacy_id TEXT, payload JSONB, email_keys TEXT[])
     )
     SELECT input.source || ':' || input.legacy_id AS id,
            ${notErasedRawRecordSql({
              source: "input.source",
              legacyId: "input.legacy_id",
              payload: "input.payload",
              emailKeys: "input.email_keys",
            })} AS admitted
       FROM input
      -- any record carrying an erased address (quarantined, or imported
      -- because a live account is named)
      WHERE EXISTS (
          SELECT 1 FROM legacy_migration_accounts erased
           WHERE ${isErasedLegacyAccountSql("erased")}
             AND erased.metadata->'${ERASED_METADATA_KEY}'->>'email_key'
                 = ANY(input.email_keys))
      -- or skipped for naming an erased account while naming a live one
      OR (NOT ${notErasedRawRecordSql({
        source: "input.source",
        legacyId: "input.legacy_id",
        payload: "input.payload",
        emailKeys: "input.email_keys",
      })}
        AND EXISTS (
          SELECT 1 FROM legacy_migration_accounts live
           WHERE NOT ${isErasedLegacyAccountSql("live")}
             AND (live.legacy_account_id IN (
                    input.payload->>'legacy_account_id',
                    input.payload->>'account_id_metadata',
                    input.payload#>>'{info,purchased,account_id}')
                  OR live.stripe_customer_id = input.payload->>'stripe_customer_id'
                  OR COALESCE(input.payload->'managers', '[]'::jsonb)
                       ? live.legacy_account_id)))
      ORDER BY 1`,
    [JSON.stringify(input)],
  );
  const admitted = rows.filter((r) => r.admitted).map(({ id }) => id);
  const held = rows.filter((r) => !r.admitted).map(({ id }) => id);
  if (rows.length > 0) {
    logger.warn(
      "import records that need review: they carry an erased address, or name an erased and a live account",
      { admitted, held },
    );
  }
  return { admitted, held };
}

export interface LegacyRawImportReport {
  // records given to the import
  processed: number;
  // records inserted or updated
  written: number;
  // held back: an address erasure can't compare, while an account is erased
  unsupported: string[];
  // need review: written anyway (a live account is named), or held back
  admittedForReview: string[];
  heldForReview: string[];
}

// Write raw dump records (both importers): under the caller's writer lock,
// key their addresses, hold back what erasure couldn't compare or what
// belongs to an erased account, and report what was actually written.
export async function writeLegacyRawRecords(
  client: PoolClient,
  rows: { source: string; legacy_id: string; payload: any }[],
): Promise<LegacyRawImportReport> {
  // keyed email addresses, checked against erased accounts (never stored);
  // keyed under the lock, so the keyring check sees every tombstone an
  // erasure could have written
  const emailKeys = createLegacyErasureEmailKeyer(client);
  const input = await Promise.all(
    rows.map(async (row) => ({
      ...row,
      email_keys: await emailKeys(row.payload?.customer_email),
    })),
  );
  const { kept, skipped } = await withoutUnsupportedEmails(client, input);
  const { admitted, held } = await classifyLegacyErasureImportConflicts(
    client,
    kept,
  );
  const { rowCount } = await client.query(
    `
    WITH input AS (
      SELECT * FROM jsonb_to_recordset($1::jsonb) AS x(
        source TEXT, legacy_id TEXT, payload JSONB, email_keys TEXT[])
    )
    INSERT INTO legacy_migration_raw_records (
      source, legacy_id, payload, created, updated
    )
    SELECT source, legacy_id, COALESCE(payload, '{}'::jsonb), NOW(), NOW()
      FROM input
     WHERE COALESCE(source, '') <> ''
       AND COALESCE(legacy_id, '') <> ''
       -- records of an erased account are not imported again
       AND ${notErasedRawRecordSql({
         source: "input.source",
         legacyId: "input.legacy_id",
         payload: "input.payload",
         emailKeys: "input.email_keys",
       })}
    -- a re-run replaces a record under the same key (owner included)
    ON CONFLICT (source, legacy_id) DO UPDATE SET
      payload=EXCLUDED.payload,
      updated=NOW()
    `,
    [JSON.stringify(kept)],
  );
  return {
    processed: rows.length,
    written: rowCount ?? 0,
    unsupported: skipped,
    admittedForReview: admitted,
    heldForReview: held,
  };
}

// The importers' report lines (warnings first).
export function describeLegacyRawImport(report: LegacyRawImportReport): {
  warnings: string[];
  summary: string;
} {
  const warnings: string[] = [];
  if (report.unsupported.length > 0) {
    warnings.push(
      `held back ${report.unsupported.length} records whose email address can't be compared with erased legacy accounts (not printable ASCII with one @); review: ${report.unsupported.join(", ")}`,
    );
  }
  if (report.heldForReview.length > 0) {
    warnings.push(
      `held back ${report.heldForReview.length} records that need review (they carry an erased legacy address, or name an erased and a live account): ${report.heldForReview.join(", ")}`,
    );
  }
  if (report.admittedForReview.length > 0) {
    warnings.push(
      `wrote ${report.admittedForReview.length} records that need review (they carry an erased legacy address, but name a live account): ${report.admittedForReview.join(", ")}`,
    );
  }
  return {
    warnings,
    summary: `processed ${report.processed} raw record(s): wrote ${report.written}, held back ${report.processed - report.written}`,
  };
}

function requiredText(value: unknown, name: string): string {
  const text = `${value ?? ""}`.trim();
  if (!text) throw new Error(`${name} is required`);
  return text;
}

// The erasure's own reason and reference are kept forever: no personal data.
export function auditText(
  value: unknown,
  name: string,
  max: number,
): string | null {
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
const rawCandidatesSql = () => `
  SELECT source, legacy_id, payload
    FROM legacy_migration_raw_records
   WHERE (source IN ('purchases', 'subscriptions')
          AND payload->>'legacy_account_id' = $1)
      OR (source = 'stripe_subscriptions'
          AND (payload->>'account_id_metadata' = $1
               OR ($2::text IS NOT NULL AND payload->>'stripe_customer_id' = $2)
               OR ($3::text IS NOT NULL
                   AND ${canonicalEmailSql("payload->>'customer_email'")}
                       = ${canonicalEmailSql("$3")})
))
      OR (source = 'site_licenses'
          AND (payload#>>'{info,purchased,account_id}' = $1
               OR COALESCE(payload->'managers', '[]'::jsonb) ? $1))
   ORDER BY source, legacy_id
`;

// An email address compared as the importers and claims do: lowercase, and
// Gmail/Googlemail addresses without dots or a +suffix.
// The ASCII whitespace both sides trim (JavaScript's trim() would also strip
// Unicode spaces, which the database would not).
const ASCII_SPACE = " \t\n\r\f\v";

export type EmailClass =
  | { kind: "absent" }
  | { kind: "unsupported" }
  | { kind: "ok"; canonical: string };

// An email address as erasure compares it, in the same order as
// canonicalEmailSql: any non-ASCII character makes it unsupported (checked
// before trimming or lowercasing); then ASCII whitespace is trimmed, it must
// be printable ASCII with exactly one @, and only then is it lowercased, with
// Gmail/Googlemail addresses without dots or a +suffix.
export function classifyEmail(value: unknown): EmailClass {
  if (value === undefined || value === null) return { kind: "absent" };
  if (typeof value !== "string") return { kind: "unsupported" };
  if (/[^\x00-\x7f]/.test(value)) return { kind: "unsupported" };
  const trimmed = asciiTrim(value);
  if (trimmed === "") return { kind: "absent" };
  if (!/^[!-~]+$/.test(trimmed)) return { kind: "unsupported" };
  const parts = trimmed.split("@");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return { kind: "unsupported" };
  }
  const local = parts[0].toLowerCase();
  const domain = parts[1].toLowerCase();
  if (domain === "gmail.com" || domain === "googlemail.com") {
    return {
      kind: "ok",
      canonical: `${local.split("+")[0].replace(/\./g, "")}@gmail.com`,
    };
  }
  return { kind: "ok", canonical: `${local}@${domain}` };
}

function asciiTrim(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && ASCII_SPACE.includes(value[start])) start++;
  while (end > start && ASCII_SPACE.includes(value[end - 1])) end--;
  return value.slice(start, end);
}

// An email address as the importers store it: a supported one ASCII-trimmed
// (and lowercased if asked); an unsupported one exactly as given (never
// trimmed or folded, so erasure still sees it as unsupported); null when
// absent. Anything but a string is malformed: the importers reject such a
// row before normalizing it, and this throws rather than stringify it.
export function importedEmail(
  value: string | null | undefined,
  { lowercase }: { lowercase: boolean },
): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    throw new Error("a malformed email address (not a string)");
  }
  const c = classifyEmail(value);
  if (c.kind === "absent") return null;
  if (c.kind === "unsupported") return value;
  const trimmed = asciiTrim(value);
  return lowercase ? trimmed.toLowerCase() : trimmed;
}

export function canonicalEmail(value: unknown): string | null {
  const c = classifyEmail(value);
  return c.kind === "ok" ? c.canonical : null;
}

let emailKeysForTesting: Buffer[] | undefined;

// HMAC keys for erased email addresses: one per site master key in the
// keyring (active first), derived for this purpose. The keys never touch the
// database. Dropping a key a tombstone names doesn't end its quarantine:
// keyringWithErasedKeyIds then refuses the keyring (fail closed).
async function emailHmacKeys(): Promise<{ id: string; key: Buffer }[]> {
  if (emailKeysForTesting != null) {
    if (emailKeysForTesting.length === 0) throw Error("no site master key");
    return emailKeysForTesting.map((key) => ({
      id: `test-${createHmac("sha256", key).update("id").digest("hex").slice(0, 8)}`,
      key,
    }));
  }
  // never creates a master key: a fresh one would match no earlier hash
  const keyring = deriveSiteMasterKeyring(
    await readExistingSiteMasterKeyring({
      secretsDir: secretsDirForTesting ?? secrets,
    }),
    "legacy-erasure-email:v1",
  );
  const ordered = [
    ...keyring.filter(({ role }) => role === "active"),
    ...keyring.filter(({ role }) => role !== "active"),
  ];
  if (ordered.length === 0) throw Error("no site master key");
  return ordered.map(({ id, key }) => ({ id, key }));
}

export function setLegacyErasureEmailKeysForTesting(keys?: Buffer[]): void {
  emailKeysForTesting = keys;
}

let secretsDirForTesting: string | undefined;
export function setLegacyErasureSecretsDirForTesting(dir?: string): void {
  secretsDirForTesting = dir;
}

function emailHmac(key: Buffer, canonical: string): string {
  return createHmac("sha256", key)
    .update(`legacy-erasure-email:${canonical}`)
    .digest("hex");
}

// The keys an importer checks a record's email address against (one per
// master key), for notErasedRawRecordSql's emailKeys.
export async function legacyErasureEmailKeys(
  email: unknown,
  client?: PoolClient,
): Promise<string[]> {
  return await createLegacyErasureEmailKeyer(client)(email);
}

// For a batch: reads the keyring at most once, and only if some address
// needs keys (a batch without supported email addresses needs no master
// key). The keyring is checked against the tombstones' key ids on the given
// client, which must hold the writer lock (or the erasure's exclusive lock)
// so no erasure can add a key id between the check and the write.
export function createLegacyErasureEmailKeyer(
  client?: PoolClient,
): (email: unknown) => Promise<string[]> {
  let keys: Promise<{ id: string; key: Buffer }[]> | undefined;
  return async (email) => {
    const canonical = canonicalEmail(email);
    if (canonical == null) return [];
    keys ??= keyringWithErasedKeyIds(client);
    return (await keys).map(({ key }) => emailHmac(key, canonical));
  };
}

// The keyring, refusing one that lacks a master key an erasure keyed an
// address with (a wrong or partial keyring would match nothing: fail open).
async function keyringWithErasedKeyIds(
  client?: PoolClient,
): Promise<{ id: string; key: Buffer }[]> {
  const keys = await emailHmacKeys();
  const { rows } = await (client ?? getPool()).query<{ id: string }>(
    `SELECT DISTINCT metadata->'${ERASED_METADATA_KEY}'->>'email_key_id' AS id
       FROM legacy_migration_accounts
      WHERE metadata->'${ERASED_METADATA_KEY}'->>'email_key_id' IS NOT NULL`,
  );
  const have = new Set(keys.map(({ id }) => id));
  const missing = rows.map(({ id }) => id).filter((id) => !have.has(id));
  if (missing.length > 0) {
    throw new Error(
      `the site master keyring lacks keys erased accounts were keyed with (${missing.join(", ")}); use the site's keyring`,
    );
  }
  return keys;
}

// Is any legacy account erased? (Then an unsupported address can't be
// compared with the erased ones.)
export async function anyLegacyAccountErased(
  client?: PoolClient,
): Promise<boolean> {
  const { rows } = await (client ?? getPool()).query(
    `SELECT 1 FROM legacy_migration_accounts a
      WHERE ${isErasedLegacyAccountSql("a")} LIMIT 1`,
  );
  return rows.length > 0;
}

// An importer's records without those whose email address is present but
// unsupported, while any account is erased: such an address can't be
// compared with the erased ones, so it is held back and reported instead.
export async function withoutUnsupportedEmails<
  T extends { source: string; legacy_id: string | null; payload: any },
>(client: PoolClient, input: T[]): Promise<{ kept: T[]; skipped: string[] }> {
  const unsupported = (row: T) =>
    classifyEmail(row.payload?.customer_email).kind === "unsupported";
  if (!input.some(unsupported) || !(await anyLegacyAccountErased(client))) {
    return { kept: input, skipped: [] };
  }
  return {
    kept: input.filter((row) => !unsupported(row)),
    skipped: input
      .filter(unsupported)
      .map(({ source, legacy_id }) => `${source}:${legacy_id}`),
  };
}

// The key kept in an erased account's tombstone (active master key).
async function erasedEmailKey(
  client: PoolClient,
  email: unknown,
): Promise<{ email_key: string; email_key_id: string } | null> {
  const canonical = canonicalEmail(email);
  if (canonical == null) return null;
  // fails (and so refuses the erasure) when no site master key is available,
  // or the keyring lacks a key an earlier erasure used (a wrong keyring's
  // hash would later block imports under the right one)
  const [active] = await keyringWithErasedKeyIds(client);
  return {
    email_key: emailHmac(active.key, canonical),
    email_key_id: active.id,
  };
}

// The same in SQL, for an email SQL expression.
export function canonicalEmailSql(email: string): string {
  // the same steps as classifyEmail: non-ASCII first, ASCII trim, then
  // printable ASCII with one @, then lower()
  const trimmed = `btrim(${email}, E' \\t\\n\\r\\f\\x0B')`;
  const e = `lower(${trimmed})`;
  return `(CASE WHEN ${email} IS NULL OR ${email} ~ '[^\\x01-\\x7f]'
      OR ${trimmed} !~ '^[!-~]+$'
      OR ${trimmed} !~ '^[^@]+@[^@]+$' THEN NULL
    WHEN split_part(${e}, '@', 2) IN ('gmail.com', 'googlemail.com')
    THEN replace(split_part(split_part(${e}, '@', 1), '+', 1), '.', '') || '@gmail.com'
    ELSE ${e} END)`;
}

interface Owner {
  legacyAccountId: string;
  stripeCustomerId: string | null;
  // null once erased
  email: string | null;
  // other legacy accounts with the same Stripe customer id
  customerIdShared: boolean;
  // Does a record's customer email match the account? true, false, or
  // undefined when it cannot be compared (erased: no address, no key).
  emailMatches: (record: RawRecord) => boolean | undefined;
}

// A scalar string id field, or undefined when absent; null when malformed.
function idField(value: unknown): string | undefined | null {
  if (value === undefined || value === null || value === "") return undefined;
  return typeof value === "string" ? value : null;
}

// Is the record the account's beyond doubt? It needs positive evidence and
// no contradiction; anything else is a conflict (and refuses the erasure).
function ownedBy(record: RawRecord, owner: Owner): boolean {
  const { source, payload } = record;
  if (payload == null || typeof payload !== "object") return false;
  const { legacyAccountId, stripeCustomerId } = owner;
  if (source === "purchases" || source === "subscriptions") {
    return idField(payload.legacy_account_id) === legacyAccountId;
  }
  if (source === "stripe_subscriptions") {
    const metadataAccount = idField(payload.account_id_metadata);
    const customer = idField(payload.stripe_customer_id);
    const customerEmail = idField(payload.customer_email);
    // malformed evidence
    if (
      metadataAccount === null ||
      customer === null ||
      customerEmail === null
    ) {
      return false;
    }
    // contradictions
    if (metadataAccount !== undefined && metadataAccount !== legacyAccountId) {
      return false;
    }
    if (
      customer !== undefined &&
      (stripeCustomerId == null ||
        customer !== stripeCustomerId ||
        owner.customerIdShared)
    ) {
      return false;
    }
    // an address that is not provably the account's (or cannot be
    // compared any more) is a conflict
    if (customerEmail !== undefined && owner.emailMatches(record) !== true) {
      return false;
    }
    // evidence: the account's metadata, or its own (unshared) customer id
    return (
      metadataAccount === legacyAccountId ||
      (stripeCustomerId != null && customer === stripeCustomerId)
    );
  }
  if (source === "site_licenses") {
    const purchaser = idField(payload.info?.purchased?.account_id);
    const managers = payload.managers;
    if (managers != null && !Array.isArray(managers)) return false;
    // purchased by the account, and no other manager (string ids only)
    return (
      purchaser === legacyAccountId &&
      (managers ?? []).every(
        (m: unknown) => typeof m === "string" && m === legacyAccountId,
      )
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
  const client = await getTransactionClient();
  try {
    // Wait for writers already running; later ones see this erasure.
    await client.query("SELECT pg_advisory_xact_lock($1)", [
      LEGACY_MIGRATION_WRITER_LOCK,
    ]);
    // under the lock: an importer may create the raw table lazily
    const rawRecordsExist =
      (
        await client.query<{ table: string | null }>(
          "SELECT to_regclass('legacy_migration_raw_records')::text AS table",
        )
      ).rows[0]?.table != null;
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
          await client.query<RawRecord>(rawCandidatesSql(), [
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
    const customerIdShared =
      account.stripe_customer_id != null &&
      (
        await client.query(
          `SELECT 1 FROM legacy_migration_accounts
            WHERE stripe_customer_id=$1 AND legacy_account_id<>$2 LIMIT 1`,
          [account.stripe_customer_id, legacyAccountId],
        )
      ).rows.length > 0;
    // A previously deleted id only makes a record a candidate: it is deleted
    // again only if it is still the account's beyond doubt.
    // Compare a record's customer email with the account's address, or,
    // once erased, with the address's keyed hash.
    const recordEmailKeys = new Map<RawRecord, string[]>();
    if (account.email_address == null && previous?.email_key != null) {
      const legacyErasureEmailKeys = createLegacyErasureEmailKeyer(client);
      for (const record of candidates) {
        if (typeof record.payload?.customer_email === "string") {
          recordEmailKeys.set(
            record,
            await legacyErasureEmailKeys(record.payload.customer_email),
          );
        }
      }
    }
    const owner: Owner = {
      legacyAccountId,
      stripeCustomerId: account.stripe_customer_id,
      email: account.email_address,
      customerIdShared,
      emailMatches: (record) => {
        const customerEmail = record.payload?.customer_email;
        if (account.email_address != null) {
          const canonical = canonicalEmail(customerEmail);
          return (
            canonical != null &&
            canonical === canonicalEmail(account.email_address)
          );
        }
        const keys = recordEmailKeys.get(record);
        if (keys == null) return undefined;
        return keys.includes(previous.email_key);
      },
    };
    const owned = candidates.filter((record) => ownedBy(record, owner));
    const conflicts = candidates.filter((record) => !owned.includes(record));

    const refusals: string[] = [];
    if (classifyEmail(account.email_address).kind === "unsupported") {
      // its records could be neither found by address nor quarantined
      refusals.push(
        "the account's email address is not one erasure can compare (printable ASCII with one @); it needs a manual erasure decision",
      );
    }
    if (
      account.stripe_customer_id != null &&
      !STRIPE_CUSTOMER_ID.test(account.stripe_customer_id)
    ) {
      // e.g. coerced by an older import from a number or an object (which
      // could hold personal data, and would be kept in the payment record)
      refusals.push(
        "the account's Stripe customer id has an unrecognized format (not cus_ followed by letters and digits); validate it manually against the source dump and Stripe first",
      );
    }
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
      ...(previous?.email_key != null
        ? { email_key: previous.email_key, email_key_id: previous.email_key_id }
        : ((await erasedEmailKey(client, account.email_address)) ?? {})),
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
