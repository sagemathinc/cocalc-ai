/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { basename, dirname, join, posix } from "node:path";
import { createJsonLineReader } from "@cocalc/util/json-lines";
import { createGunzip } from "node:zlib";

import getPool from "@cocalc/database/pool";
import {
  normalizePublicDirectorySharePath,
  normalizePublicDirectoryShareSlug,
} from "@cocalc/server/public-directory-shares";
import {
  isUnsupportedLegacyProxyPublicPath,
  normalizeLegacyPublicPathDescription,
} from "@cocalc/server/legacy-migration/public-path-slugs";
import { is_valid_uuid_string as isValidUUID } from "@cocalc/util/misc";
import { OTHER_SETTINGS_LEGACY_MIGRATION_PROJECTS_BUTTON } from "@cocalc/util/legacy-migration";
import {
  isErasedLegacyAccountIdSql,
  isErasedLegacyAccountSql,
  createLegacyErasureEmailKeyer,
  importedEmail,
  legacyErasureImportConflicts,
  withoutUnsupportedEmails,
  notErasedRawRecordSql,
  withLegacyMigrationWriterLock,
  withoutErasedLegacyUsersSql,
} from "./erase-account";

type ImportTarget =
  | "accounts"
  | "projects"
  | "project_names"
  | "artifacts"
  | "purchases"
  | "subscriptions"
  | "stripe_subscriptions"
  | "site_licenses"
  | "public_paths";

type Options = {
  dir?: string;
  stripeSubscriptionsCsv?: string;
  only?: Set<string>;
  limit?: number;
  batchSize: number;
  dryRun: boolean;
  enableLegacyProjectsButton: boolean;
};

type ImportStats = {
  file: string;
  repairedRows: number;
  // rows rejected for a malformed identity field (malformedIdentityFields)
  malformedRows: number;
  // later rows with an id an earlier row of the file already had
  duplicateRows: number;
  conflictingDuplicateRows: number;
  rows: number;
  batches: number;
  publicPathDetails?: PublicPathImportCounters;
};

type ImportFileSpec = {
  file: string;
  format: "ndjson-gz" | "stripe-csv";
  target: ImportTarget;
};

type PublicPathImportCounters = {
  duplicateSlugs: number;
  filePathsAsDirectories: number;
  invalidSiteLicenseIds: number;
  skippedInvalid: number;
  skippedMissingProject: number;
  skippedMissingRequired: number;
  skippedProxy: number;
};

const DEFAULT_BATCH_SIZE = 2000;
const DEFAULT_ARTIFACT_BUCKET = "cocalc-projects";
const DEFAULT_ARTIFACT_KEY_PREFIX = "prod3/default/";
const DEFAULT_ARTIFACT_KEY_SUFFIX = ".tar.zst";
const LEGACY_SOURCE_PROJECT_LABEL = "legacy.cocalc.com/project_id";
const STRIPE_SUBSCRIPTIONS_SOURCE: ImportTarget = "stripe_subscriptions";
let poolUsed = false;
let rawRecordsSchemaReady: Promise<void> | undefined;
let projectsSchemaReady: Promise<void> | undefined;
let accountsSchemaReady: Promise<void> | undefined;
let repairedRows = 0;
const publicPathCounters: PublicPathImportCounters = {
  duplicateSlugs: 0,
  filePathsAsDirectories: 0,
  invalidSiteLicenseIds: 0,
  skippedInvalid: 0,
  skippedMissingProject: 0,
  skippedMissingRequired: 0,
  skippedProxy: 0,
};
const seenPublicPathSlugs = new Map<string, string>();

function publicPathCounterSnapshot(): PublicPathImportCounters {
  return { ...publicPathCounters };
}

function publicPathCounterDelta(
  before: PublicPathImportCounters,
): PublicPathImportCounters {
  return {
    duplicateSlugs: publicPathCounters.duplicateSlugs - before.duplicateSlugs,
    filePathsAsDirectories:
      publicPathCounters.filePathsAsDirectories - before.filePathsAsDirectories,
    invalidSiteLicenseIds:
      publicPathCounters.invalidSiteLicenseIds - before.invalidSiteLicenseIds,
    skippedInvalid: publicPathCounters.skippedInvalid - before.skippedInvalid,
    skippedMissingProject:
      publicPathCounters.skippedMissingProject - before.skippedMissingProject,
    skippedMissingRequired:
      publicPathCounters.skippedMissingRequired - before.skippedMissingRequired,
    skippedProxy: publicPathCounters.skippedProxy - before.skippedProxy,
  };
}

function pool() {
  poolUsed = true;
  return getPool();
}

function usage(): never {
  console.log(`Usage:
  node packages/server/dist/legacy-migration/import-dump.js --dir <dump-dir> [options]

Options:
  --dir <path>          Directory containing *.ndjson.gz files from kucalc db legacy-migration-dump.
                        Optional when only running --enable-legacy-projects-button.
  --stripe-subscriptions-csv <path>
                        Optional Stripe subscriptions CSV export. If omitted,
                        import-dump auto-detects stripe_subscriptions.csv in
                        the dump directory or subscriptions.csv next to it.
  --only <list>         Comma-separated import targets: accounts,projects,project_names,artifacts,purchases,subscriptions,stripe_subscriptions,site_licenses,public_paths.
  --limit <n>           Stop after importing n rows per file, useful for smoke tests.
  --batch-size <n>      Rows per database batch. Default: ${DEFAULT_BATCH_SIZE}.
  --dry-run             Parse files and report counts without writing to the database.
  --enable-legacy-projects-button
                        After import, enable the Projects-page Legacy Projects button
                        for current accounts with matching primary or verified emails.
                        Existing explicit user choices are preserved.
  --help                Show this help.
`);
  process.exit(0);
}

function parseArgs(argv: string[]): Options {
  const options: Partial<Options> = {
    batchSize: DEFAULT_BATCH_SIZE,
    dryRun: false,
    enableLegacyProjectsButton: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") usage();
    if (arg === "--dry-run") {
      options.dryRun = true;
      continue;
    }
    if (arg === "--enable-legacy-projects-button") {
      options.enableLegacyProjectsButton = true;
      continue;
    }
    const value = argv[++i];
    if (value == null || value.startsWith("--")) {
      throw new Error(`missing value for ${arg}`);
    }
    if (arg === "--dir") {
      options.dir = value;
    } else if (arg === "--stripe-subscriptions-csv") {
      options.stripeSubscriptionsCsv = value;
    } else if (arg === "--only") {
      options.only = new Set(
        value
          .split(",")
          .map((x) => x.trim())
          .filter(Boolean),
      );
    } else if (arg === "--limit") {
      options.limit = positiveInt(value, "--limit");
    } else if (arg === "--batch-size") {
      options.batchSize = positiveInt(value, "--batch-size");
    } else {
      throw new Error(`unknown argument ${arg}`);
    }
  }
  if (!options.dir && !options.enableLegacyProjectsButton) {
    throw new Error(
      "--dir is required unless --enable-legacy-projects-button is set",
    );
  }
  if (options.only) {
    const allowed = new Set([
      "accounts",
      "projects",
      "project_names",
      "artifacts",
      "purchases",
      "subscriptions",
      "stripe_subscriptions",
      "site_licenses",
      "public_paths",
    ]);
    const unknown = [...options.only].filter((x) => !allowed.has(x));
    if (unknown.length > 0) {
      throw new Error(`unknown --only target(s): ${unknown.join(", ")}`);
    }
  }
  return options as Options;
}

function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (ch === '"') {
        quoted = false;
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      quoted = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else if (ch !== "\r") {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((row) => row.some((field) => field.trim() !== ""));
}

function numberValue(value: unknown): number {
  const n = Number(`${value ?? ""}`.replace(/,/g, ""));
  return Number.isFinite(n) ? n : 0;
}

function utcIso(value: unknown): string | null {
  const s = clean(value);
  if (!s) return null;
  const ms = new Date(`${s.replace(" ", "T")}Z`).getTime();
  return Number.isFinite(ms) ? new Date(ms).toISOString() : s;
}

function positiveInt(value: string, name: string): number {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return n;
}

function clean(value: unknown): string | null {
  const s = `${value ?? ""}`.trim();
  return s || null;
}

function canonicalEmailSql(expression: string): string {
  return `
    CASE
      WHEN split_part(${expression}, '@', 2) IN ('gmail.com', 'googlemail.com')
        THEN regexp_replace(split_part(split_part(${expression}, '@', 1), '+', 1), '\\.', '', 'g') || '@gmail.com'
      ELSE ${expression}
    END
  `;
}

async function enableLegacyProjectsButtonForMatchingAccounts(): Promise<number> {
  const legacyCanonical = canonicalEmailSql("lower(email_address)");
  const currentCanonical = canonicalEmailSql("email");
  const { rowCount } = await pool().query(
    `
    WITH legacy_project_accounts AS (
      SELECT owner_legacy_account_id AS legacy_account_id
        FROM legacy_migration_projects
       WHERE COALESCE(hidden, false) IS FALSE
         AND owner_legacy_account_id IS NOT NULL
      UNION
      SELECT account_id AS legacy_account_id
        FROM legacy_migration_projects p
        CROSS JOIN LATERAL jsonb_object_keys(
          CASE
            WHEN jsonb_typeof(p.legacy_users) = 'object' THEN p.legacy_users
            ELSE '{}'::jsonb
          END
        ) AS users(account_id)
       WHERE COALESCE(p.hidden, false) IS FALSE
    ),
    legacy_email_keys AS (
      SELECT DISTINCT lower(email_address) AS email_key
        FROM legacy_migration_accounts legacy
        JOIN legacy_project_accounts projects
          ON projects.legacy_account_id = legacy.legacy_account_id
       WHERE COALESCE(email_address, '') <> ''
      UNION
      SELECT DISTINCT ${legacyCanonical} AS email_key
        FROM legacy_migration_accounts legacy
        JOIN legacy_project_accounts projects
          ON projects.legacy_account_id = legacy.legacy_account_id
       WHERE COALESCE(email_address, '') <> ''
    ),
    current_email_keys AS (
      SELECT account_id, lower(email_address) AS email
        FROM accounts
       WHERE COALESCE(deleted, false) IS FALSE
         AND COALESCE(email_address, '') <> ''
      UNION
      SELECT account_id, lower(email)
        FROM accounts
        CROSS JOIN LATERAL jsonb_object_keys(
          CASE
            WHEN jsonb_typeof(email_address_verified) = 'object'
              THEN email_address_verified
            ELSE '{}'::jsonb
          END
        ) AS verified(email)
       WHERE COALESCE(deleted, false) IS FALSE
    ),
    current_account_keys AS (
      SELECT account_id, email AS email_key
        FROM current_email_keys
      UNION
      SELECT account_id, ${currentCanonical} AS email_key
        FROM current_email_keys
    ),
    target_accounts AS (
      SELECT DISTINCT current_keys.account_id
        FROM current_account_keys current_keys
        JOIN legacy_email_keys legacy USING (email_key)
    )
    UPDATE accounts account
       SET other_settings = COALESCE(account.other_settings, '{}'::jsonb)
         || jsonb_build_object($1::text, true)
      FROM target_accounts target
     WHERE account.account_id = target.account_id
       AND NOT (COALESCE(account.other_settings, '{}'::jsonb) ? $1::text)
    `,
    [OTHER_SETTINGS_LEGACY_MIGRATION_PROJECTS_BUTTON],
  );
  return rowCount ?? 0;
}

async function ensureProjectsSchema(): Promise<void> {
  projectsSchemaReady ??= (async () => {
    await pool().query(`
      ALTER TABLE legacy_migration_projects
        ADD COLUMN IF NOT EXISTS name TEXT
    `);
    await pool().query(`
      ALTER TABLE legacy_migration_projects
        ADD COLUMN IF NOT EXISTS disk_mb DOUBLE PRECISION
    `);
    await pool().query(`
      CREATE INDEX IF NOT EXISTS legacy_migration_projects_disk_mb_idx
        ON legacy_migration_projects(disk_mb)
    `);
  })();
  await projectsSchemaReady;
}

async function ensureAccountsSchema(): Promise<void> {
  accountsSchemaReady ??= (async () => {
    await pool().query(`
      ALTER TABLE legacy_migration_accounts
        ADD COLUMN IF NOT EXISTS stripe_customer_id VARCHAR(128)
    `);
    await pool().query(`
      CREATE INDEX IF NOT EXISTS legacy_migration_accounts_stripe_customer_id_idx
        ON legacy_migration_accounts(stripe_customer_id)
    `);
  })();
  await accountsSchemaReady;
}

function defaultArtifactKey(legacyProjectId: string | null): string | null {
  return legacyProjectId
    ? `${DEFAULT_ARTIFACT_KEY_PREFIX}${legacyProjectId}${DEFAULT_ARTIFACT_KEY_SUFFIX}`
    : null;
}

async function requeueSkippedRestoresWithArtifacts(
  rows: Record<string, any>[],
): Promise<void> {
  const ids = rows
    .map((row) => clean(row.legacy_project_id))
    .filter((id): id is string => id != null);
  if (ids.length === 0) return;
  await pool().query(
    `
    INSERT INTO project_labels
      (project_id, key, value, created_by, updated_by, created_at, updated_at)
    SELECT i.project_id,
           $2,
           i.legacy_project_id,
           i.owner_account_id,
           i.owner_account_id,
           NOW(),
           NOW()
      FROM legacy_migration_project_imports i
     WHERE i.legacy_project_id=ANY($1::TEXT[])
       AND i.project_id IS NOT NULL
    ON CONFLICT (project_id, key)
    DO UPDATE SET value=EXCLUDED.value,
                  updated_by=EXCLUDED.updated_by,
                  updated_at=NOW()
    `,
    [ids, LEGACY_SOURCE_PROJECT_LABEL],
  );
  await pool().query(
    `
    UPDATE legacy_migration_project_imports i
       SET restore_status='pending',
           restore_error=NULL,
           restore_mode='full',
           restore_claimed_until=NULL,
           restore_worker_id=NULL,
           updated=NOW()
      FROM legacy_migration_projects p
     WHERE i.legacy_project_id=p.legacy_project_id
       AND i.legacy_project_id=ANY($1::TEXT[])
       AND i.project_id IS NOT NULL
       AND COALESCE(i.restore_mode, 'full')='full'
       AND i.restore_status='skipped'
       AND COALESCE(p.artifact_status, '')='available'
       AND COALESCE(p.artifact_key, '') <> ''
       AND COALESCE(p.artifact_manifest->>'r2_key', '')=p.artifact_key
       AND (
         p.artifact_manifest ?| ARRAY[
           'compressed_bytes',
           'compressed_size_bytes',
           'artifact_bytes',
           'object_bytes',
           'r2_bytes'
         ]
         OR COALESCE((p.artifact_manifest->'archive') ?| ARRAY[
           'compressed_bytes',
           'object_bytes'
         ], false)
         OR COALESCE((p.artifact_manifest->'artifact') ? 'bytes', false)
       )
    `,
    [ids],
  );
}

function targetForFile(file: string): ImportTarget | undefined {
  const name = basename(file);
  if (name === "accounts.ndjson.gz") return "accounts";
  if (name === "projects.ndjson.gz") return "projects";
  if (name === "project_names.ndjson.gz") return "project_names";
  if (name === "artifacts.ndjson.gz") return "artifacts";
  if (name === "purchases.ndjson.gz") return "purchases";
  if (name === "subscriptions.ndjson.gz") return "subscriptions";
  if (name === "site_licenses.ndjson.gz") return "site_licenses";
  if (name === "public_paths.ndjson.gz") return "public_paths";
  return undefined;
}

function candidateStripeSubscriptionsCsv(dir: string): string | undefined {
  const candidates = [
    join(dir, "stripe_subscriptions.csv"),
    join(dirname(dir), "subscriptions.csv"),
  ];
  return candidates.find((file) => existsSync(file));
}

async function loadManifest(dir: string): Promise<Record<string, any> | null> {
  const path = join(dir, "manifest.json");
  if (!existsSync(path)) return null;
  return JSON.parse(await readFile(path, "utf8"));
}

async function* readRows(
  file: string,
  limit: number | undefined,
): AsyncGenerator<Record<string, any>> {
  const stream = createReadStream(file).pipe(createGunzip());
  const lines = createJsonLineReader(stream);
  let count = 0;
  for await (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    yield parseDumpRow(trimmed);
    count += 1;
    if (limit != null && count >= limit) break;
  }
  stream.destroy();
}

function parseDumpRow(line: string): Record<string, any> {
  try {
    return JSON.parse(line);
  } catch (err) {
    // Some legacy exports double-escaped embedded quotes inside JSON strings,
    // e.g. "Edie \\"Danger\\"" instead of "Edie \"Danger\"".
    const repaired = line.replace(/\\\\(?=")/g, "\\");
    if (repaired === line) {
      throw err;
    }
    try {
      repairedRows += 1;
      return JSON.parse(repaired);
    } catch (repairErr) {
      throw new Error(
        `invalid legacy dump JSON row: ${err}; quote repair also failed: ${repairErr}`,
      );
    }
  }
}

async function upsertAccounts(rows: Record<string, any>[]): Promise<void> {
  await ensureAccountsSchema();
  await withLegacyMigrationWriterLock(async (client) => {
    await client.query(
      `
    WITH input AS (
      SELECT *
        FROM jsonb_to_recordset($1::jsonb) AS x(
          legacy_account_id TEXT,
          email_address TEXT,
          email_address_verified BOOLEAN,
          first_name TEXT,
          last_name TEXT,
          display_name TEXT,
          stripe_customer_id TEXT,
          last_active TIMESTAMPTZ,
          metadata JSONB
        )
    )
    INSERT INTO legacy_migration_accounts (
      legacy_account_id,
      email_address,
      email_address_verified,
      first_name,
      last_name,
      display_name,
      stripe_customer_id,
      last_active,
      metadata,
      created,
      updated
    )
    SELECT legacy_account_id,
           -- already normalized by importedEmail (lower() would fold
           -- an unsupported address such as a Kelvin sign into ASCII)
           NULLIF(email_address, ''),
           COALESCE(email_address_verified, false),
           first_name,
           last_name,
           display_name,
           NULLIF(stripe_customer_id, ''),
           last_active,
           COALESCE(metadata, '{}'::jsonb),
           NOW(),
           NOW()
      FROM input
     WHERE COALESCE(legacy_account_id, '') <> ''
    ON CONFLICT (legacy_account_id) DO UPDATE SET
      email_address=EXCLUDED.email_address,
      email_address_verified=EXCLUDED.email_address_verified,
      first_name=EXCLUDED.first_name,
      last_name=EXCLUDED.last_name,
      display_name=EXCLUDED.display_name,
      stripe_customer_id=EXCLUDED.stripe_customer_id,
      last_active=EXCLUDED.last_active,
      metadata=EXCLUDED.metadata,
      updated=NOW()
    -- an erased account stays erased when the dump is imported again
    WHERE NOT ${isErasedLegacyAccountSql("legacy_migration_accounts")}
    `,
      [JSON.stringify(rows)],
    );
  });
  await requeueSkippedRestoresWithArtifacts(rows);
}

function legacyBoolean(value: unknown): boolean {
  return value === true || `${value}`.toLowerCase() === "true";
}

async function upsertProjects(rows: Record<string, any>[]): Promise<void> {
  await ensureProjectsSchema();
  // Under the writer lock, so an erasure's project check sees these rows; an
  // erased account is never made an owner or user of a project again.
  await withLegacyMigrationWriterLock(async (client) => {
    await client.query(
      `
    WITH input AS (
      SELECT *
        FROM jsonb_to_recordset($1::jsonb) AS x(
          legacy_project_id TEXT,
          name TEXT,
          title TEXT,
          description TEXT,
          owner_legacy_account_id TEXT,
          legacy_users JSONB,
          hidden BOOLEAN,
          deleted BOOLEAN,
          last_edited TIMESTAMPTZ,
          last_active TIMESTAMPTZ,
          disk_mb DOUBLE PRECISION,
          artifact_bucket TEXT,
          artifact_key TEXT,
          manifest_key TEXT,
          artifact_status TEXT,
          artifact_manifest JSONB,
          metadata JSONB
        )
    )
    INSERT INTO legacy_migration_projects (
      legacy_project_id,
      name,
      title,
      description,
      owner_legacy_account_id,
      legacy_users,
      hidden,
      last_edited,
      last_active,
      disk_mb,
      artifact_bucket,
      artifact_key,
      manifest_key,
      artifact_status,
      artifact_manifest,
      metadata,
      created,
      updated
    )
    SELECT legacy_project_id,
           NULLIF(name, ''),
           title,
           description,
           owner_legacy_account_id,
           ${withoutErasedLegacyUsersSql("input.legacy_users")},
           COALESCE(hidden, false),
           last_edited,
           last_active,
           CASE WHEN disk_mb >= 0 THEN disk_mb ELSE NULL END,
           artifact_bucket,
           artifact_key,
           manifest_key,
           COALESCE(NULLIF(artifact_status, ''), 'unknown'),
           artifact_manifest,
           COALESCE(metadata, '{}'::jsonb),
           NOW(),
           NOW()
      FROM input
     WHERE COALESCE(legacy_project_id, '') <> ''
       AND COALESCE(deleted, false)=false
       AND COALESCE(hidden, false)=false
       AND NOT ${isErasedLegacyAccountIdSql("input.owner_legacy_account_id")}
    ON CONFLICT (legacy_project_id) DO UPDATE SET
      name=COALESCE(EXCLUDED.name, legacy_migration_projects.name),
      title=EXCLUDED.title,
      description=EXCLUDED.description,
      owner_legacy_account_id=EXCLUDED.owner_legacy_account_id,
      legacy_users=EXCLUDED.legacy_users,
      hidden=EXCLUDED.hidden,
      last_edited=EXCLUDED.last_edited,
      last_active=EXCLUDED.last_active,
      disk_mb=COALESCE(EXCLUDED.disk_mb, legacy_migration_projects.disk_mb),
      artifact_bucket=COALESCE(EXCLUDED.artifact_bucket, legacy_migration_projects.artifact_bucket),
      artifact_key=COALESCE(EXCLUDED.artifact_key, legacy_migration_projects.artifact_key),
      manifest_key=COALESCE(EXCLUDED.manifest_key, legacy_migration_projects.manifest_key),
      artifact_status=CASE
        WHEN EXCLUDED.artifact_key IS NOT NULL OR EXCLUDED.artifact_status <> 'unknown'
          THEN EXCLUDED.artifact_status
        ELSE legacy_migration_projects.artifact_status
      END,
      artifact_manifest=COALESCE(EXCLUDED.artifact_manifest, legacy_migration_projects.artifact_manifest),
      metadata=EXCLUDED.metadata,
      updated=NOW()
    `,
      [JSON.stringify(rows)],
    );
  });
  await requeueSkippedRestoresWithArtifacts(rows);
}

async function upsertProjectNames(rows: Record<string, any>[]): Promise<void> {
  await ensureProjectsSchema();
  await pool().query(
    `
    WITH input AS (
      SELECT *
        FROM jsonb_to_recordset($1::jsonb) AS x(
          legacy_project_id TEXT,
          name TEXT
        )
    )
    UPDATE legacy_migration_projects projects
       SET name=NULLIF(input.name, ''),
           updated=NOW()
      FROM input
     WHERE projects.legacy_project_id=input.legacy_project_id
       AND COALESCE(input.legacy_project_id, '') <> ''
       AND COALESCE(input.name, '') <> ''
    `,
    [JSON.stringify(rows)],
  );
}

async function upsertArtifacts(rows: Record<string, any>[]): Promise<void> {
  await pool().query(
    `
    WITH input AS (
      SELECT *
        FROM jsonb_to_recordset($1::jsonb) AS x(
          legacy_project_id TEXT,
          artifact_bucket TEXT,
          artifact_key TEXT,
          manifest_key TEXT,
          artifact_status TEXT,
          artifact_manifest JSONB
        )
    )
    INSERT INTO legacy_migration_projects (
      legacy_project_id,
      artifact_bucket,
      artifact_key,
      manifest_key,
      artifact_status,
      artifact_manifest,
      metadata,
      created,
      updated
    )
    SELECT legacy_project_id,
           artifact_bucket,
           artifact_key,
           manifest_key,
           COALESCE(NULLIF(artifact_status, ''), 'available'),
           artifact_manifest,
           '{}'::jsonb,
           NOW(),
           NOW()
      FROM input
     WHERE COALESCE(legacy_project_id, '') <> ''
    ON CONFLICT (legacy_project_id) DO UPDATE SET
      artifact_bucket=EXCLUDED.artifact_bucket,
      artifact_key=EXCLUDED.artifact_key,
      manifest_key=EXCLUDED.manifest_key,
      artifact_status=EXCLUDED.artifact_status,
      artifact_manifest=EXCLUDED.artifact_manifest,
      updated=NOW()
    `,
    [JSON.stringify(rows)],
  );
}

function legacyPublicPathSlug(row: Record<string, any>): string {
  const raw =
    clean(row.url) ??
    clean(row.name) ??
    (clean(row.project_id) && clean(row.path)
      ? `${clean(row.project_id)}/${clean(row.path)}`
      : null);
  if (!raw) {
    throw Error("public_paths row has no usable url, name, or project/path");
  }
  let slug = raw.trim();
  try {
    if (/^https?:\/\//i.test(slug)) {
      slug = new URL(slug).pathname;
    }
  } catch {
    // Fall through to path-style normalization below.
  }
  slug = slug.replace(/^\/+|\/+$/g, "");
  if (slug.toLowerCase().startsWith("share/")) {
    slug = slug.slice("share/".length);
  }
  return normalizePublicDirectoryShareSlug(slug);
}

function uniqueLegacyPublicPathSlug({
  slug,
  legacyId,
}: {
  slug: string;
  legacyId: string;
}): string {
  const key = slug.toLowerCase();
  const existing = seenPublicPathSlugs.get(key);
  if (existing == null || existing === legacyId) {
    seenPublicPathSlugs.set(key, legacyId);
    return slug;
  }
  publicPathCounters.duplicateSlugs += 1;
  const prefix = legacyId.slice(0, 10);
  return normalizePublicDirectoryShareSlug(`${slug}~${prefix}`);
}

function looksLikeLegacyFilePath(path: string): boolean {
  if (path === ".") return false;
  const tail = posix.basename(path);
  return /\.[A-Za-z0-9][A-Za-z0-9_-]{0,15}$/.test(tail);
}

function normalizeLegacyPublicPathSharePath(rawPath: unknown): {
  path: string;
  original_path: string;
  original_path_type: "directory" | "file";
} {
  const originalPath = normalizePublicDirectorySharePath(clean(rawPath) ?? ".");
  if (!looksLikeLegacyFilePath(originalPath)) {
    return {
      path: originalPath,
      original_path: originalPath,
      original_path_type: "directory",
    };
  }
  publicPathCounters.filePathsAsDirectories += 1;
  return {
    path: normalizePublicDirectorySharePath(posix.dirname(originalPath)),
    original_path: originalPath,
    original_path_type: "file",
  };
}

function validUuidOrNull(value: unknown): string | null {
  const normalized = clean(value);
  if (normalized == null) {
    return null;
  }
  if (isValidUUID(normalized)) {
    return normalized;
  }
  publicPathCounters.invalidSiteLicenseIds += 1;
  return null;
}

async function ensureRawRecordsSchema(): Promise<void> {
  rawRecordsSchemaReady ??= (async () => {
    await pool().query(`
      CREATE TABLE IF NOT EXISTS legacy_migration_raw_records (
        source VARCHAR(64) NOT NULL,
        legacy_id TEXT NOT NULL,
        payload JSONB NOT NULL,
        created TIMESTAMP NOT NULL DEFAULT NOW(),
        updated TIMESTAMP NOT NULL DEFAULT NOW(),
        PRIMARY KEY (source, legacy_id)
      )
    `);
    await pool().query(`
      CREATE INDEX IF NOT EXISTS legacy_migration_raw_records_updated_idx
        ON legacy_migration_raw_records(updated)
    `);
    await pool().query(`
      CREATE INDEX IF NOT EXISTS legacy_migration_raw_records_public_paths_project_id_idx
        ON legacy_migration_raw_records ((payload->>'project_id'), updated DESC)
        WHERE source='public_paths'
    `);
  })();
  await rawRecordsSchemaReady;
}

function rawRecordId(row: Record<string, any>): string | null {
  return (
    clean(row.id) ??
    clean(row.subscription_id) ??
    clean(row.legacy_project_id) ??
    clean(row.legacy_account_id) ??
    clean(row.invoice_id)
  );
}

async function upsertRawRecords(
  source: ImportTarget,
  rows: Record<string, any>[],
): Promise<void> {
  await ensureRawRecordsSchema();
  const payload = rows
    .map((row) => ({
      source,
      legacy_id: rawRecordId(row),
      payload: row,
    }))
    .filter(
      (row) =>
        row.legacy_id != null &&
        (source !== "public_paths" || !row.payload.__skip_public_path),
    );
  if (payload.length === 0) return;
  await withLegacyMigrationWriterLock(async (client) => {
    // keyed email addresses, checked against erased accounts (never
    // stored); keyed under the lock, so the keyring check sees every
    // tombstone an erasure could have written
    const emailKeys = createLegacyErasureEmailKeyer(client);
    const input = await Promise.all(
      payload.map(async (row) => ({
        ...row,
        email_keys: await emailKeys(row.payload?.customer_email),
      })),
    );
    const { kept, skipped } = await withoutUnsupportedEmails(client, input);
    if (skipped.length > 0) {
      console.warn(
        `skipped ${skipped.length} records whose email address can't be compared with erased legacy accounts (not printable ASCII with one @); review: ${skipped.join(", ")}`,
      );
    }
    const conflicts = await legacyErasureImportConflicts(client, kept);
    if (conflicts.length > 0) {
      console.warn(
        `${conflicts.length} records need review (they carry an erased legacy address, or name an erased and a live account): ${conflicts.join(", ")}`,
      );
    }
    await client.query(
      `
    WITH input AS (
      SELECT *
        FROM jsonb_to_recordset($1::jsonb) AS x(
          source TEXT,
          legacy_id TEXT,
          payload JSONB,
          email_keys TEXT[]
        )
    )
    INSERT INTO legacy_migration_raw_records (
      source,
      legacy_id,
      payload,
      created,
      updated
    )
    SELECT source,
           legacy_id,
           COALESCE(payload, '{}'::jsonb),
           NOW(),
           NOW()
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
    ON CONFLICT (source, legacy_id) DO UPDATE SET
      payload=EXCLUDED.payload,
      updated=NOW()
    `,
      [JSON.stringify(kept)],
    );
  });
}

async function writeBatch(
  target: ImportTarget,
  rows: Record<string, any>[],
  dryRun: boolean,
): Promise<void> {
  if (dryRun || rows.length === 0) return;
  if (target === "accounts") {
    await upsertAccounts(rows);
  } else if (target === "projects") {
    await upsertProjects(rows);
  } else if (target === "project_names") {
    await upsertProjectNames(rows);
  } else if (target === "artifacts") {
    await upsertArtifacts(rows);
  } else if (target === "public_paths") {
    await upsertRawRecords(target, rows);
  } else {
    await upsertRawRecords(target, rows);
  }
}

async function importFile({
  file,
  format,
  target,
  options,
}: {
  file: string;
  format: ImportFileSpec["format"];
  target: ImportTarget;
  options: Options;
}): Promise<ImportStats> {
  const batch: Record<string, any>[] = [];
  const repairedRowsStart = repairedRows;
  const publicPathCountersStart =
    target === "public_paths" ? publicPathCounterSnapshot() : undefined;
  let rows = 0;
  let batches = 0;
  let malformedRows = 0;
  let duplicateRows = 0;
  let conflictingDuplicateRows = 0;
  // raw record id -> digest of the first row with it (17 and "17" are the
  // same id: in one batch the upsert would fail, across batches the later
  // row would silently replace the first, possibly with another owner)
  const seen = new Map<string, string>();
  let line = 0;
  const source =
    format === "stripe-csv"
      ? readStripeSubscriptionCsvRows(file, options.limit)
      : readRows(file, options.limit);
  for await (const row of source) {
    line += 1;
    const malformed = malformedIdentityFields(target, row);
    if (malformed.length > 0) {
      // never coerced: ["a"] must not become the owner "a"
      malformedRows += 1;
      console.warn(
        `skipped ${target} row ${line} of ${basename(file)}: malformed ${malformed.join(", ")} (not a ${malformed.length > 1 ? "string each" : "string"}); fix the source and import it again`,
      );
      continue;
    }
    normalizeRow(target, row);
    if (
      target === "projects" &&
      (legacyBoolean(row.deleted) || legacyBoolean(row.hidden))
    ) {
      continue;
    }
    if (DEDUPLICATED_RAW_TARGETS.has(target)) {
      const id = rawRecordId(row);
      if (id != null) {
        const digest = createHash("sha256")
          .update(JSON.stringify(row))
          .digest("base64");
        const first = seen.get(id);
        if (first != null) {
          duplicateRows += 1;
          if (first !== digest) {
            conflictingDuplicateRows += 1;
            console.warn(
              `skipped ${target} row ${line} of ${basename(file)}: id ${id} is also an earlier row's, with different content; the first is kept, fix the source and import it again`,
            );
          }
          continue;
        }
        seen.set(id, digest);
      }
    }
    batch.push(row);
    rows += 1;
    if (batch.length >= options.batchSize) {
      await writeBatch(target, batch, options.dryRun);
      batches += 1;
      batch.length = 0;
    }
  }
  if (batch.length > 0) {
    await writeBatch(target, batch, options.dryRun);
    batches += 1;
  }
  return {
    file,
    rows,
    batches,
    malformedRows,
    duplicateRows,
    conflictingDuplicateRows,
    repairedRows: repairedRows - repairedRowsStart,
    publicPathDetails: publicPathCountersStart
      ? publicPathCounterDelta(publicPathCountersStart)
      : undefined,
  };
}

// A row's identity fields (ids and the account email address) that are
// present but malformed: they must be strings (record ids may also be
// numbers). Missing (null or undefined) is not malformed. clean() would
// stringify such a value, e.g. turn a purchase's legacy_account_id ["a"]
// into the owner "a", which erasure would then take as positive evidence.
const DEDUPLICATED_RAW_TARGETS = new Set<ImportTarget>([
  "purchases",
  "subscriptions",
  "stripe_subscriptions",
  "site_licenses",
]);

// every field rawRecordId may take the record's id from, and the owner
const RAW_ID_FIELDS = [
  "id",
  "subscription_id",
  "legacy_project_id",
  "legacy_account_id",
  "invoice_id",
];
const IDENTITY_FIELDS: Record<ImportTarget, string[]> = {
  accounts: ["legacy_account_id", "email_address", "stripe_customer_id"],
  projects: ["legacy_project_id", "owner_legacy_account_id"],
  project_names: RAW_ID_FIELDS,
  artifacts: ["legacy_project_id"],
  purchases: RAW_ID_FIELDS,
  subscriptions: RAW_ID_FIELDS,
  stripe_subscriptions: [],
  site_licenses: RAW_ID_FIELDS,
  public_paths: ["id", "project_id"],
};
const NUMERIC_ID_FIELDS = new Set(["id"]);

function malformedIdentityFields(
  target: ImportTarget,
  row: Record<string, any>,
): string[] {
  if (row == null || typeof row !== "object" || Array.isArray(row)) {
    return ["row"];
  }
  return IDENTITY_FIELDS[target].filter((field) => {
    const value = row[field];
    if (value === undefined || value === null) return false;
    if (typeof value === "string") return false;
    return !(
      NUMERIC_ID_FIELDS.has(field) &&
      typeof value === "number" &&
      Number.isSafeInteger(value)
    );
  });
}

function normalizeRow(target: ImportTarget, row: Record<string, any>): void {
  if (target === "accounts") {
    row.legacy_account_id = clean(row.legacy_account_id);
    // never trimmed or folded when erasure can't compare it
    row.email_address = importedEmail(row.email_address, { lowercase: true });
    row.first_name = clean(row.first_name);
    row.last_name = clean(row.last_name);
    row.display_name = clean(row.display_name);
  } else if (target === "projects") {
    row.legacy_project_id = clean(row.legacy_project_id);
    row.name = clean(row.name);
    row.owner_legacy_account_id = clean(row.owner_legacy_account_id);
    row.title = clean(row.title);
    row.description = clean(row.description);
    row.artifact_bucket = clean(row.artifact_bucket);
    row.artifact_key = clean(row.artifact_key);
    row.manifest_key = clean(row.manifest_key);
    row.artifact_status = clean(row.artifact_status) ?? "unknown";
    if (!row.artifact_key && row.legacy_project_id) {
      row.artifact_bucket = row.artifact_bucket ?? DEFAULT_ARTIFACT_BUCKET;
      row.artifact_key = defaultArtifactKey(row.legacy_project_id);
      row.artifact_status = "available";
    }
  } else if (target === "artifacts") {
    row.legacy_project_id = clean(row.legacy_project_id);
    row.artifact_bucket = clean(row.artifact_bucket);
    row.artifact_key = clean(row.artifact_key);
    row.manifest_key = clean(row.manifest_key);
    row.artifact_status = clean(row.artifact_status) ?? "available";
  } else if (target === "public_paths") {
    row.id = clean(row.id);
    row.project_id = clean(row.project_id);
    if (!row.id || !row.project_id || !isValidUUID(row.project_id)) {
      row.__skip_public_path = true;
      publicPathCounters.skippedMissingRequired += 1;
      return;
    }
    if (isUnsupportedLegacyProxyPublicPath(row)) {
      row.__skip_public_path = true;
      publicPathCounters.skippedProxy += 1;
      return;
    }
    try {
      const slug = legacyPublicPathSlug(row);
      const sharePath = normalizeLegacyPublicPathSharePath(row.path);
      row.path = sharePath.path;
      row.original_path = sharePath.original_path;
      row.original_path_type = sharePath.original_path_type;
      row.slug = uniqueLegacyPublicPathSlug({
        slug,
        legacyId: row.id,
      });
    } catch {
      row.__skip_public_path = true;
      publicPathCounters.skippedInvalid += 1;
      return;
    }
    row.name = clean(row.name);
    row.description = normalizeLegacyPublicPathDescription(row.description);
    row.url = clean(row.url);
    row.legacy_site_license_id = clean(row.site_license_id);
    row.site_license_id = validUuidOrNull(row.site_license_id);
  } else {
    row.id = clean(row.id);
    row.legacy_account_id = clean(row.legacy_account_id);
    row.legacy_project_id = clean(row.legacy_project_id);
    row.name = clean(row.name);
  }
}

async function* readStripeSubscriptionCsvRows(
  file: string,
  limit: number | undefined,
): AsyncGenerator<Record<string, any>> {
  const csvRows = parseCsv(await readFile(file, "utf8"));
  const headers = csvRows.shift();
  if (!headers) return;
  const index = new Map(headers.map((field, i) => [field, i]));
  const get = (row: string[], field: string) => row[index.get(field) ?? -1];
  let count = 0;
  for (const row of csvRows) {
    const normalized = {
      subscription_id: clean(get(row, "id")) ?? "",
      stripe_customer_id: clean(get(row, "Customer ID")) ?? "",
      customer_email: importedEmail(get(row, "Customer Email"), {
        lowercase: false,
      }),
      plan: clean(get(row, "Plan")) ?? "",
      quantity: numberValue(get(row, "Quantity")) || 1,
      currency: (clean(get(row, "Currency")) ?? "").toLowerCase(),
      interval: clean(get(row, "Interval")) ?? "",
      amount: numberValue(get(row, "Amount")),
      status: clean(get(row, "Status")) ?? "",
      created: utcIso(get(row, "Created (UTC)")),
      start_date: utcIso(get(row, "Start Date (UTC)")),
      current_period_start: utcIso(get(row, "Current Period Start (UTC)")),
      current_period_end: utcIso(get(row, "Current Period End (UTC)")),
      customer_name: clean(get(row, "Customer Name")),
      service_metadata: clean(get(row, "service (metadata)")),
      invoice_ninja_metadata: clean(get(row, "invoice_ninja (metadata)")),
      account_id_metadata: clean(get(row, "account_id (metadata)")),
      license_id_metadata: clean(get(row, "license_id (metadata)")),
    };
    if (!normalized.subscription_id || !normalized.stripe_customer_id) {
      continue;
    }
    yield normalized;
    count += 1;
    if (limit != null && count >= limit) return;
  }
}

async function filesToImport(options: Options): Promise<ImportFileSpec[]> {
  if (!options.dir) {
    throw new Error("--dir is required to import dump files");
  }
  const dir = options.dir;
  const entries = await readdir(dir);
  const files: ImportFileSpec[] = [];
  for (const entry of entries) {
    if (!entry.endsWith(".ndjson.gz")) continue;
    const file = join(dir, entry);
    const target = targetForFile(file);
    if (target == null || (options.only && !options.only.has(target))) {
      continue;
    }
    files.push({ file, format: "ndjson-gz", target });
  }
  const stripeCsv =
    options.stripeSubscriptionsCsv ?? candidateStripeSubscriptionsCsv(dir);
  if (
    stripeCsv &&
    (!options.only || options.only.has(STRIPE_SUBSCRIPTIONS_SOURCE))
  ) {
    files.push({
      file: stripeCsv,
      format: "stripe-csv",
      target: STRIPE_SUBSCRIPTIONS_SOURCE,
    });
  }
  const order: Record<ImportTarget, number> = {
    accounts: 0,
    projects: 1,
    project_names: 2,
    artifacts: 3,
    purchases: 4,
    subscriptions: 5,
    stripe_subscriptions: 6,
    site_licenses: 7,
    public_paths: 8,
  };
  return files.sort((a, b) => order[a.target] - order[b.target]);
}

// The whole import, as the command line runs it (exported for tests).
export async function runLegacyDumpImport(argv: string[]): Promise<void> {
  const options = parseArgs(argv);
  if (!options.dir) {
    if (options.dryRun) {
      console.log(
        "skipping Legacy Projects button backfill because --dry-run is set",
      );
    } else {
      const changed = await enableLegacyProjectsButtonForMatchingAccounts();
      console.log(
        `enabled Legacy Projects button for ${changed} matching account(s)`,
      );
    }
    return;
  }
  const manifest = await loadManifest(options.dir);
  if (manifest) {
    console.log(
      `legacy migration dump: ${manifest.format ?? "unknown"} ${manifest.created ?? ""}`,
    );
  }
  const files = await filesToImport(options);
  if (files.length === 0) {
    throw new Error(`no supported dump files found in ${options.dir}`);
  }
  for (const { file, format, target } of files) {
    console.log(`importing ${target} from ${file}`);
    const stats = await importFile({ file, format, target, options });
    console.log(
      `imported ${stats.rows} ${target} row(s) from ${basename(stats.file)} in ${stats.batches} batch(es)`,
    );
    if (stats.duplicateRows > 0) {
      console.warn(
        `skipped ${stats.duplicateRows} row(s) repeating an earlier id in ${basename(stats.file)} (${stats.conflictingDuplicateRows} with different content)`,
      );
    }
    if (stats.malformedRows > 0) {
      console.warn(
        `skipped ${stats.malformedRows} row(s) with a malformed identity field in ${basename(stats.file)}`,
      );
    }
    if (stats.repairedRows > 0) {
      console.log(
        `repaired ${stats.repairedRows} legacy over-escaped JSON row(s) in ${basename(stats.file)}`,
      );
    }
    if (stats.publicPathDetails) {
      const details = stats.publicPathDetails;
      console.log(
        `public_paths details: ${details.filePathsAsDirectories} file path(s) imported as containing directories; ${details.duplicateSlugs} duplicate slug(s) suffixed; ${details.invalidSiteLicenseIds} invalid site_license_id value(s) preserved in metadata; ${details.skippedInvalid} invalid row(s) skipped; ${details.skippedMissingProject} row(s) skipped because the project has not been migrated; ${details.skippedMissingRequired} row(s) skipped due to missing required fields; ${details.skippedProxy} unsupported proxy row(s) skipped`,
      );
    }
  }
  if (options.enableLegacyProjectsButton) {
    if (options.dryRun) {
      console.log(
        "skipping Legacy Projects button backfill because --dry-run is set",
      );
    } else {
      const changed = await enableLegacyProjectsButtonForMatchingAccounts();
      console.log(
        `enabled Legacy Projects button for ${changed} matching account(s)`,
      );
    }
  }
}

if (require.main === module) {
  runLegacyDumpImport(process.argv.slice(2))
    .catch((err) => {
      console.error(err);
      process.exitCode = 1;
    })
    .finally(async () => {
      if (poolUsed) {
        await getPool().end();
      }
    });
}
